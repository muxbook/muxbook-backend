import type { Client, Pool } from "../db/pool.js";

export type WebhookEventType =
  | "deposit.received"
  | "payout.sent"
  | "payout.queued"
  | "payout.cancelled"
  | "payout.failed"
  | "book_transfer.recorded"
  | "clawback.detected"
  | "config.changed"
  | "reconciliation.mismatch";

/**
 * Adds a notification to the outbox. Call it inside the same transaction as
 * the change it describes, so a notification exists exactly when the change
 * was committed. The dispatcher delivers it later.
 */
export async function enqueueWebhook(client: Client, type: WebhookEventType, payload: unknown): Promise<void> {
  await client.query("insert into webhook_deliveries (event_type, payload) values ($1, $2)", [
    type,
    JSON.stringify(payload),
  ]);
}

export interface WebhookDelivery {
  id: string;
  type: string;
  status: "delivered" | "pending" | "failed";
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

/**
 * Recent notifications, newest first. `failed` means every attempt was used
 * up; `pending` ones are still being retried.
 */
export async function listDeliveries(
  pool: Pool,
  filter: { status?: WebhookDelivery["status"]; limit: number; offset: number },
  maxAttempts: number,
): Promise<WebhookDelivery[]> {
  const rows = await pool.query<{
    id: string;
    event_type: string;
    attempts: number;
    last_error: string | null;
    next_attempt_at: Date;
    delivered_at: Date | null;
    created_at: Date;
  }>(
    `select id, event_type, attempts, last_error, next_attempt_at, delivered_at, created_at
       from (
         select *, case when delivered_at is not null then 'delivered'
                        when attempts >= $1 then 'failed' else 'pending' end as status
           from webhook_deliveries
       ) d
      where ($2::text is null or status = $2)
      order by id desc limit $3 offset $4`,
    [maxAttempts, filter.status ?? null, filter.limit, filter.offset],
  );
  return rows.rows.map((r) => {
    const status = r.delivered_at ? "delivered" : r.attempts >= maxAttempts ? "failed" : "pending";
    return {
      id: r.id,
      type: r.event_type,
      status,
      attempts: r.attempts,
      lastError: r.last_error,
      nextAttemptAt: status === "pending" ? r.next_attempt_at.toISOString() : null,
      deliveredAt: r.delivered_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
    };
  });
}

/** Gives a failed or waiting notification a fresh set of attempts, starting now. Returns false if it was delivered or doesn't exist. */
export async function retryDelivery(pool: Pool, id: string): Promise<boolean> {
  if (!/^\d{1,18}$/.test(id)) return false;
  const result = await pool.query(
    `update webhook_deliveries set attempts = 0, next_attempt_at = now(), last_error = null
      where id = $1 and delivered_at is null`,
    [id],
  );
  return (result.rowCount ?? 0) > 0;
}
