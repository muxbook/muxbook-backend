import type { Client } from "../db/pool.js";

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
