import { createHmac } from "node:crypto";

import type { Pool } from "../db/pool.js";

/** Attempts before a delivery is abandoned (about a day of retries). */
export const MAX_ATTEMPTS = 12;
const TIMEOUT_MS = 10_000;

/**
 * The signature header value: `t=<unix seconds>,v1=<hex HMAC-SHA256>` over
 * `"<t>.<body>"`. Receivers recompute it with the shared secret and reject
 * stale timestamps to stop replays.
 */
export function signPayload(secret: string, body: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/** Seconds to wait before retry number `attempts` (1-based): 10s, 20s, 40s … capped at 1 hour. */
export function backoffSeconds(attempts: number): number {
  return Math.min(10 * 2 ** (attempts - 1), 3600);
}

/**
 * Delivers outbox rows to the configured URL. Rows are claimed with
 * `for update skip locked`, so several workers never send the same row.
 */
export class WebhookDispatcher {
  constructor(
    private readonly pool: Pool,
    private readonly url: string,
    private readonly secret: string,
  ) {}

  async deliverDue(batch = 20): Promise<number> {
    const client = await this.pool.connect();
    let delivered = 0;
    try {
      await client.query("begin");
      const due = await client.query<{ id: string; event_type: string; payload: unknown; attempts: number; created_at: Date }>(
        `select id, event_type, payload, attempts, created_at from webhook_deliveries
          where delivered_at is null and attempts < $1 and next_attempt_at <= now()
          order by id limit $2
          for update skip locked`,
        [MAX_ATTEMPTS, batch],
      );
      for (const row of due.rows) {
        const body = JSON.stringify({
          id: row.id,
          type: row.event_type,
          createdAt: row.created_at.toISOString(),
          data: row.payload,
        });
        const error = await this.post(body);
        if (error === null) {
          await client.query("update webhook_deliveries set delivered_at = now(), attempts = attempts + 1, last_error = null where id = $1", [row.id]);
          delivered += 1;
        } else {
          const attempts = row.attempts + 1;
          await client.query(
            `update webhook_deliveries
                set attempts = $2, last_error = $3,
                    next_attempt_at = now() + make_interval(secs => $4)
              where id = $1`,
            [row.id, attempts, error, backoffSeconds(attempts)],
          );
        }
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
    return delivered;
  }

  /** Returns null on a 2xx response, otherwise a short error description. */
  private async post(body: string): Promise<string | null> {
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "muxbook-signature": signPayload(this.secret, body, Math.floor(Date.now() / 1000)),
        },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return response.ok ? null : `HTTP ${response.status}`;
    } catch (error) {
      return (error as Error).message;
    }
  }
}
