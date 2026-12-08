import { timingSafeEqual } from "node:crypto";

import cors from "@fastify/cors";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";

import type { Config } from "../config.js";
import { collectSnapshot, renderMetrics } from "../metrics.js";
import type { Pool } from "../db/pool.js";
import type { Indexer } from "../indexer/indexer.js";
import { availableBalance, inFlight, subBalance } from "../ledger/journal.js";
import { safeCell, toCsv } from "../ledger/csv.js";
import { entriesFor, listEvents, tokenTotals } from "../ledger/queries.js";
import { subAccount } from "../ledger/postings.js";
import { parseAddress } from "../stellar/addresses.js";
import type { Chain } from "../stellar/chain.js";
import { jsonSafe } from "../stellar/events.js";
import type { BookTransfers } from "../services/bookTransfers.js";
import type { Customers } from "../services/customers.js";
import { notFound, ServiceError } from "../services/errors.js";
import type { Payouts } from "../services/payouts.js";
import type { Reconciler } from "../services/reconciler.js";
import type { TokenDirectory } from "../services/tokens.js";
import { MAX_ATTEMPTS } from "../webhooks/dispatcher.js";
import { listDeliveries, retryDelivery } from "../webhooks/outbox.js";

import { createThrottle } from "./throttle.js";

export interface Deps {
  config: Config;
  pool: Pool;
  chain: Chain;
  indexer: Indexer;
  customers: Customers;
  payouts: Payouts;
  bookTransfers: BookTransfers;
  reconciler: Reconciler;
  tokens: TokenDirectory;
}

// ---------- request schemas ----------

const u64 = z
  .union([z.string(), z.number().int()])
  .transform((v) => String(v))
  .refine((v) => /^\d{1,20}$/.test(v) && BigInt(v) <= 0xffffffffffffffffn, "must be a u64")
  .transform((v) => BigInt(v));
const amount = z
  .union([z.string(), z.number().int()])
  .transform((v) => String(v))
  .refine((v) => /^\d{1,39}$/.test(v) && BigInt(v) > 0n, "must be a positive integer in base units")
  .transform((v) => BigInt(v));
const page = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const createCustomer = z.object({
  label: z.string().trim().min(1).max(200).optional(),
  externalRef: z.string().trim().min(1).max(200).optional(),
});
const createPayout = z.object({
  idempotencyKey: z.string().min(1).max(200).optional(),
  subId: u64,
  token: z.string(),
  destination: z.string(),
  amount,
  queue: z.boolean().optional(),
});
const createBookTransfer = z.object({
  idempotencyKey: z.string().min(1).max(200).optional(),
  fromSub: u64,
  toSub: u64,
  token: z.string(),
  amount,
});

export async function buildServer(
  deps: Deps,
  /** Called for every route as it is registered. Tests use it to compare the routes with the OpenAPI description. */
  onRoute?: (method: string, url: string) => void,
): Promise<FastifyInstance> {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });
  if (onRoute) app.addHook("onRoute", (route) => [route.method].flat().forEach((m) => onRoute(m, route.url)));
  await app.register(cors, { origin: false });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ServiceError) {
      return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof z.ZodError) {
      const message = error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
      return reply.status(400).send({ error: { code: "invalid_request", message } });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status < 500) {
      return reply.status(status).send({ error: { code: "invalid_request", message: (error as Error).message } });
    }
    app.log.error(error);
    return reply.status(500).send({ error: { code: "internal", message: "internal error" } });
  });

  const expectedKey = Buffer.from(deps.config.API_KEY);
  // Ten wrong keys per client address per 15 minutes.
  const keyThrottle = createThrottle({ perClient: 10, windowMs: 15 * 60 * 1000 });
  const requireKey = async (request: FastifyRequest, reply: FastifyReply) => {
    const blocked = keyThrottle.blockedFor(request.ip);
    if (blocked > 0) {
      return reply
        .status(429)
        .header("retry-after", String(blocked))
        .send({ error: { code: "too_many_attempts", message: `too many wrong API keys; try again in ${blocked} seconds` } });
    }
    const header = request.headers.authorization ?? "";
    const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
    if (given.length !== expectedKey.length || !timingSafeEqual(given, expectedKey)) {
      keyThrottle.fail(request.ip);
      return reply.status(401).send({ error: { code: "unauthorized", message: "missing or invalid API key" } });
    }
    keyThrottle.succeed(request.ip);
  };

  const tokenSet = new Set(deps.config.WATCH_TOKENS);
  const checkToken = (token: string) => {
    if (!tokenSet.has(token)) throw new ServiceError(400, "invalid_request", `token ${token} is not watched`);
    return token;
  };

  // ---------- public ----------

  // 503 when the database is unreachable or the last indexer run failed, so
  // load balancers and uptime checks see the problem, not just a crash.
  app.get("/health", async (_request, reply) => {
    const indexer = deps.indexer.getStatus();
    let database = true;
    try {
      await deps.pool.query("select 1");
    } catch {
      database = false;
    }
    const ok = database && indexer.lastError === null;
    return reply.status(ok ? 200 : 503).send({ ok, database, indexer });
  });

  // ---------- authenticated ----------

  await app.register(
    async (v1) => {
      v1.addHook("onRequest", requireKey);

      v1.get("/overview", async () => {
        const [totals, latest, customers, tokens] = await Promise.all([
          tokenTotals(deps.pool, deps.config.WATCH_TOKENS),
          deps.reconciler.latest(),
          deps.customers.count(),
          deps.tokens.all(),
        ]);
        return {
          network: deps.config.STELLAR_NETWORK,
          omnibus: deps.chain.omnibusId,
          customers,
          indexer: deps.indexer.getStatus(),
          tokens: totals.map((t) => ({
            ...t,
            metadata: tokens.find((m) => m.token === t.token) ?? null,
            reconciliation: latest.find((r) => r.token === t.token) ?? null,
          })),
        };
      });

      // Prometheus text format. Prometheus can send the API key as a bearer token.
      v1.get("/metrics", async (_request, reply) => {
        const snapshot = await collectSnapshot(deps.pool, deps.indexer.getStatus(), deps.config.WATCH_TOKENS, await deps.reconciler.latest());
        return reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8").send(renderMetrics(snapshot));
      });

      v1.get("/tokens", async () => ({ tokens: await deps.tokens.all() }));

      v1.get("/config", async () => {
        const [signers, thresholds, paused, policies] = await Promise.all([
          deps.chain.signers(),
          deps.chain.thresholds(),
          deps.chain.isPaused(),
          Promise.all(
            deps.config.WATCH_TOKENS.map(async (token) => ({
              token,
              policy: await deps.chain.policy(token),
              window: await deps.chain.spendWindow(token),
            })),
          ),
        ]);
        return jsonSafe({ omnibus: deps.chain.omnibusId, signers, thresholds, paused, policies });
      });

      // customers

      v1.post("/customers", async (request, reply) => {
        const body = createCustomer.parse(request.body ?? {});
        const customer = await deps.customers.create(body);
        return reply.status(201).send(customer);
      });

      v1.get("/customers", async (request) => {
        const query = page.extend({ q: z.string().trim().min(1).max(200).optional() }).parse(request.query);
        return deps.customers.list(query.limit, query.offset, query.q);
      });

      v1.get("/customers/:subId", async (request) => {
        const subId = u64.parse((request.params as { subId: string }).subId);
        const customer = await deps.customers.get(subId);
        const balances = await Promise.all(
          deps.config.WATCH_TOKENS.map(async (token) => ({
            token,
            balance: (await subBalance(deps.pool, subId, token)).toString(),
            inFlight: (await inFlight(deps.pool, subId, token)).toString(),
            available: (await availableBalance(deps.pool, subId, token)).toString(),
          })),
        );
        return { ...customer, balances };
      });

      v1.get("/customers/:subId/entries", async (request) => {
        const subId = u64.parse((request.params as { subId: string }).subId);
        const query = z
          .object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().regex(/^\d+$/).optional() })
          .parse(request.query);
        return { entries: await entriesFor(deps.pool, subAccount(subId), query.limit, query.before) };
      });

      // The customer's whole journal as CSV, oldest first, for statements and audits.
      v1.get("/customers/:subId/entries.csv", async (request, reply) => {
        const subId = u64.parse((request.params as { subId: string }).subId);
        await deps.customers.get(subId);
        const lines: string[][] = [];
        let before: string | undefined;
        for (;;) {
          const batch = await entriesFor(deps.pool, subAccount(subId), 200, before);
          for (const e of batch) {
            lines.push([e.closedAt, String(e.ledger), e.kind, e.token, e.change, safeCell(e.description), e.txHash]);
          }
          if (batch.length < 200) break;
          before = batch[batch.length - 1]!.entryId;
        }
        lines.reverse();
        return reply
          .header("content-type", "text/csv; charset=utf-8")
          .header("content-disposition", `attachment; filename="customer-${subId}-journal.csv"`)
          .send(toCsv(["closed_at", "ledger", "kind", "token", "change", "description", "tx_hash"], lines));
      });

      v1.get("/sub-accounts/unregistered", async () => ({ subAccounts: await deps.customers.unregistered() }));

      v1.get("/suspense", async (request) => {
        const query = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(request.query);
        const balances = await Promise.all(
          deps.config.WATCH_TOKENS.map(async (token) => ({
            token,
            balance: (await subBalance(deps.pool, 0n, token)).toString(),
            available: (await availableBalance(deps.pool, 0n, token)).toString(),
          })),
        );
        const deposits = await listEvents(deps.pool, { limit: query.limit, suspenseOnly: true });
        return { balances, deposits };
      });

      // Explains an address: whose deposit address is it?
      v1.get("/addresses/:address", async (request) => {
        const { address } = request.params as { address: string };
        const parsed = parseAddress(address);
        if (!parsed) throw new ServiceError(400, "invalid_request", "not a Stellar address");
        const ours = parsed.base === deps.chain.omnibusId;
        const subId = ours ? (parsed.muxedId ?? 0n) : null;
        const customer = subId !== null && subId > 0n ? await deps.customers.find(subId) : null;
        return {
          ...jsonSafe(parsed) as object,
          belongsToOmnibus: ours,
          subId: subId?.toString() ?? null,
          suspense: ours && subId === 0n,
          customer,
        };
      });

      // payouts

      v1.post("/payouts", async (request, reply) => {
        const body = createPayout.parse(request.body ?? {});
        const idempotencyKey = idempotencyKeyOf(request, body.idempotencyKey);
        const payout = await deps.payouts.create({
          idempotencyKey,
          subId: body.subId,
          token: checkToken(body.token),
          destination: body.destination,
          amount: body.amount,
          forceQueue: body.queue,
        });
        return reply.status(payout.state === "failed" ? 422 : 201).send(payout);
      });

      v1.get("/payouts", async (request) => {
        const query = page
          .extend({
            state: z.enum(["submitting", "submitted", "queued", "sent", "cancelled", "failed"]).optional(),
            subId: u64.optional(),
          })
          .parse(request.query);
        return { payouts: await deps.payouts.list(query) };
      });

      v1.get("/payouts/:id", async (request) => deps.payouts.get((request.params as { id: string }).id));
      v1.post("/payouts/:id/cancel", async (request) => deps.payouts.cancel((request.params as { id: string }).id));
      v1.post("/payouts/:id/execute", async (request) => deps.payouts.execute((request.params as { id: string }).id));

      // book transfers

      v1.post("/book-transfers", async (request, reply) => {
        const body = createBookTransfer.parse(request.body ?? {});
        const transfer = await deps.bookTransfers.create({
          idempotencyKey: idempotencyKeyOf(request, body.idempotencyKey),
          fromSub: body.fromSub,
          toSub: body.toSub,
          token: checkToken(body.token),
          amount: body.amount,
        });
        return reply.status(transfer.state === "failed" ? 422 : 201).send(transfer);
      });

      v1.get("/book-transfers", async (request) => {
        const query = page.extend({ subId: u64.optional() }).parse(request.query);
        return { bookTransfers: await deps.bookTransfers.list(query.limit, query.offset, query.subId) };
      });

      // chain record

      v1.get("/events", async (request) => {
        const query = z
          .object({
            kind: z.string().max(40).optional(),
            limit: z.coerce.number().int().min(1).max(200).default(50),
            before: z.string().max(64).optional(),
          })
          .parse(request.query);
        return { events: await listEvents(deps.pool, { kind: query.kind, limit: query.limit, beforeId: query.before }) };
      });

      v1.get("/reconciliations", async (request) => {
        const query = z
          .object({ limit: z.coerce.number().int().min(1).max(200).default(50), token: z.string().optional() })
          .parse(request.query);
        return { reconciliations: await deps.reconciler.list(query.limit, query.token) };
      });

      // webhook outbox

      v1.get("/webhooks", async (request) => {
        const query = page.extend({ status: z.enum(["delivered", "pending", "failed"]).optional() }).parse(request.query);
        return { deliveries: await listDeliveries(deps.pool, query, MAX_ATTEMPTS) };
      });

      v1.post("/webhooks/:id/retry", async (request, reply) => {
        const { id } = request.params as { id: string };
        if (!(await retryDelivery(deps.pool, id))) throw notFound(`undelivered webhook ${id}`);
        return reply.status(202).send({ id, status: "pending" });
      });

      v1.post("/reconciliations/run", async () => ({ reconciliations: await deps.reconciler.runAll() }));
    },
    { prefix: "/v1" },
  );

  return app;
}

/** The `Idempotency-Key` header wins over a body field; one is required. */
function idempotencyKeyOf(request: FastifyRequest, fromBody: string | undefined): string {
  const header = request.headers["idempotency-key"];
  const key = (Array.isArray(header) ? header[0] : header) ?? fromBody;
  if (!key) throw new ServiceError(400, "invalid_request", "send an Idempotency-Key header or idempotencyKey field");
  return key;
}
