/**
 * Webhook signing and backoff are pure and always tested. Delivery runs
 * against a real Postgres (TEST_DATABASE_URL) and a local HTTP receiver.
 */
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { migrate } from "../src/db/migrate.js";
import { createPool, withTransaction, type Pool } from "../src/db/pool.js";
import { backoffSeconds, MAX_ATTEMPTS, signPayload, WebhookDispatcher } from "../src/webhooks/dispatcher.js";
import { verifySignature } from "../src/webhooks/verify.js";
import { enqueueWebhook, listDeliveries, retryDelivery } from "../src/webhooks/outbox.js";

describe("signPayload", () => {
  const secret = "0123456789abcdef";

  it("signs `<timestamp>.<body>` with HMAC-SHA256", () => {
    const body = '{"id":"1"}';
    const expected = createHmac("sha256", secret).update(`1700000000.${body}`).digest("hex");
    expect(signPayload(secret, body, 1_700_000_000)).toBe(`t=1700000000,v1=${expected}`);
  });

  it("changes with the secret, the body and the timestamp", () => {
    const base = signPayload(secret, "{}", 1);
    expect(signPayload("another-secret-value", "{}", 1)).not.toBe(base);
    expect(signPayload(secret, '{"a":1}', 1)).not.toBe(base);
    expect(signPayload(secret, "{}", 2)).not.toBe(base);
  });
});

describe("backoffSeconds", () => {
  it("doubles from 10 seconds and stops at one hour", () => {
    expect([1, 2, 3, 4].map(backoffSeconds)).toEqual([10, 20, 40, 80]);
    expect(backoffSeconds(9)).toBe(2560);
    expect(backoffSeconds(10)).toBe(3600);
    expect(backoffSeconds(MAX_ATTEMPTS)).toBe(3600);
  });
});

interface Received {
  signature: string | undefined;
  body: string;
}

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("WebhookDispatcher (postgres)", () => {
  const secret = "test-webhook-secret-123";
  let pool: Pool;
  let server: Server;
  let endpoint: string;
  let received: Received[];
  let respondWith = 200;

  const readBody = (request: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let data = "";
      request.on("data", (chunk) => (data += chunk));
      request.on("end", () => resolve(data));
    });

  beforeAll(async () => {
    pool = createPool(url!);
    await pool.query("drop schema public cascade; create schema public;");
    await migrate(pool);
    server = createServer(async (request, response) => {
      received.push({ signature: request.headers["muxbook-signature"] as string | undefined, body: await readBody(request) });
      response.statusCode = respondWith;
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks`;
  });

  beforeEach(async () => {
    received = [];
    respondWith = 200;
    await pool.query("truncate webhook_deliveries restart identity");
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool?.end();
  });

  const enqueue = (type: Parameters<typeof enqueueWebhook>[1], payload: unknown) =>
    withTransaction(pool, (client) => enqueueWebhook(client, type, payload));

  it("delivers a signed notification once", async () => {
    await enqueue("deposit.received", { subId: "1", amount: "500" });
    const dispatcher = new WebhookDispatcher(pool, endpoint, secret);

    expect(await dispatcher.deliverDue()).toBe(1);
    expect(await dispatcher.deliverDue()).toBe(0);

    expect(received).toHaveLength(1);
    const [{ signature, body }] = received as [Received];
    const message = JSON.parse(body) as { id: string; type: string; data: unknown };
    expect(message).toMatchObject({ id: "1", type: "deposit.received", data: { subId: "1", amount: "500" } });

    // The receiver can verify the signature with the shared secret.
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(signature ?? "") ?? [];
    expect(createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")).toBe(v1);
    expect(Math.abs(Number(t) - Date.now() / 1000)).toBeLessThan(30);
  });

  it("keeps a failed delivery and schedules a retry", async () => {
    respondWith = 500;
    await enqueue("payout.sent", { id: "p1" });
    const dispatcher = new WebhookDispatcher(pool, endpoint, secret);

    expect(await dispatcher.deliverDue()).toBe(0);
    const row = await pool.query<{ attempts: number; last_error: string; delivered_at: Date | null; wait: number }>(
      `select attempts, last_error, delivered_at,
              extract(epoch from next_attempt_at - now())::float as wait
         from webhook_deliveries`,
    );
    expect(row.rows[0]).toMatchObject({ attempts: 1, last_error: "HTTP 500", delivered_at: null });
    expect(row.rows[0]!.wait).toBeGreaterThan(5);
    expect(row.rows[0]!.wait).toBeLessThanOrEqual(10);

    // Not due yet: nothing is sent until the backoff passes.
    await dispatcher.deliverDue();
    expect(received).toHaveLength(1);

    // After the backoff the receiver recovers and the same notification arrives.
    respondWith = 200;
    await pool.query("update webhook_deliveries set next_attempt_at = now()");
    expect(await dispatcher.deliverDue()).toBe(1);
    expect(received).toHaveLength(2);
    expect(JSON.parse(received[1]!.body).id).toBe("1");
  });

  it("gives up after the maximum number of attempts", async () => {
    await enqueue("payout.failed", { id: "p2" });
    await pool.query("update webhook_deliveries set attempts = $1", [MAX_ATTEMPTS]);
    const dispatcher = new WebhookDispatcher(pool, endpoint, secret);

    expect(await dispatcher.deliverDue()).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("records an unreachable receiver as an error, not a crash", async () => {
    await enqueue("config.changed", {});
    const dispatcher = new WebhookDispatcher(pool, "http://127.0.0.1:1/hooks", secret);

    expect(await dispatcher.deliverDue()).toBe(0);
    const row = await pool.query<{ attempts: number; last_error: string }>("select attempts, last_error from webhook_deliveries");
    expect(row.rows[0]!.attempts).toBe(1);
    expect(row.rows[0]!.last_error).toBeTruthy();
  });

  it("delivers notifications in the order they were written", async () => {
    await enqueue("deposit.received", { n: 1 });
    await enqueue("deposit.received", { n: 2 });
    await enqueue("deposit.received", { n: 3 });
    await new WebhookDispatcher(pool, endpoint, secret).deliverDue();
    expect(received.map((r) => JSON.parse(r.body).data.n)).toEqual([1, 2, 3]);
  });

  it("lists deliveries by status and retries an abandoned one", async () => {
    await enqueue("deposit.received", { n: 1 });
    await enqueue("payout.sent", { n: 2 });
    await enqueue("payout.failed", { n: 3 });
    const dispatcher = new WebhookDispatcher(pool, endpoint, secret);
    await pool.query("update webhook_deliveries set attempts = $1, last_error = 'HTTP 500' where id = 3", [MAX_ATTEMPTS]);
    await pool.query("update webhook_deliveries set next_attempt_at = now() + interval '1 hour' where id = 2");
    await dispatcher.deliverDue(); // sends #1 only

    const status = async (s?: "delivered" | "pending" | "failed") =>
      (await listDeliveries(pool, { status: s, limit: 50, offset: 0 }, MAX_ATTEMPTS)).map((d) => [d.id, d.status]);
    expect(await status()).toEqual([["3", "failed"], ["2", "pending"], ["1", "delivered"]]);
    expect(await status("failed")).toEqual([["3", "failed"]]);

    expect(await retryDelivery(pool, "3")).toBe(true);
    expect(await dispatcher.deliverDue()).toBe(1);
    expect(await status("delivered")).toEqual([["3", "delivered"], ["1", "delivered"]]);

    // A delivered or unknown notification can't be retried.
    expect(await retryDelivery(pool, "3")).toBe(false);
    expect(await retryDelivery(pool, "999")).toBe(false);
    expect(await retryDelivery(pool, "abc")).toBe(false);
  });
});

describe("verifySignature", () => {
  const secret = "0123456789abcdef";
  const body = '{"id":"7","type":"payout.sent"}';
  const now = 1_700_000_000;
  const header = signPayload(secret, body, now);

  it("accepts what signPayload produced", () => {
    expect(verifySignature(secret, body, header, now)).toBe("ok");
  });

  it("rejects a changed body or the wrong secret", () => {
    expect(verifySignature(secret, body + " ", header, now)).toBe("mismatch");
    expect(verifySignature("another-secret-value", body, header, now)).toBe("mismatch");
  });

  it("rejects old and far-future timestamps, but not ones inside the tolerance", () => {
    expect(verifySignature(secret, body, header, now + 301)).toBe("stale");
    expect(verifySignature(secret, body, header, now - 301)).toBe("stale");
    expect(verifySignature(secret, body, header, now + 300)).toBe("ok");
  });

  it("rejects a missing or malformed header", () => {
    for (const bad of [undefined, "", "v1=abc", `t=${now}`, `t=${now},v1=short`, `t=abc,v1=${"0".repeat(64)}`]) {
      expect(verifySignature(secret, body, bad, now)).toBe("malformed");
    }
  });

  it("does not accept a valid signature moved to another timestamp", () => {
    const mac = header.split("v1=")[1]!;
    expect(verifySignature(secret, body, `t=${now + 1},v1=${mac}`, now)).toBe("mismatch");
  });
});
