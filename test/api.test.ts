/**
 * HTTP-level tests for the API: authentication, request validation, error
 * mapping and the health check. Services are replaced with small fakes, so no
 * database or network is needed; the services have their own tests.
 */
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { buildServer, type Deps } from "../src/api/server.js";
import type { Config } from "../src/config.js";
import type { IndexerStatus } from "../src/indexer/indexer.js";
import { notFound } from "../src/services/errors.js";
import { customerAddress } from "../src/stellar/addresses.js";
import { randomAccount, randomContract } from "./helpers.js";

process.env.LOG_LEVEL = "silent";

const API_KEY = "test-api-key-0123456789";
const auth = { authorization: `Bearer ${API_KEY}` };
const token = randomContract();
const omnibus = randomContract();

/** What the fakes saw and what they should do next. */
const state = {
  databaseUp: true,
  indexerError: null as string | null,
  payoutInputs: [] as Array<Record<string, unknown>>,
};

function fakeDeps(): Deps {
  const indexerStatus = (): IndexerStatus => ({
    lastLedger: 100,
    latestLedger: 100,
    lagLedgers: 0,
    lastError: state.indexerError,
    lastRunAt: null,
  });
  return {
    config: { API_KEY, WATCH_TOKENS: [token], STELLAR_NETWORK: "testnet" } as unknown as Config,
    pool: {
      query: async () => {
        if (!state.databaseUp) throw new Error("connection refused");
        return { rows: [] };
      },
    },
    chain: { omnibusId: omnibus },
    indexer: { getStatus: indexerStatus },
    customers: {
      find: async () => null,
      get: async (subId: bigint) => {
        throw notFound(`customer ${subId}`);
      },
    },
    payouts: {
      create: async (input: Record<string, unknown>) => {
        state.payoutInputs.push(input);
        return { id: "p1", state: "submitted" };
      },
      get: async (id: string) => {
        throw notFound(`payout ${id}`);
      },
    },
    bookTransfers: {},
    reconciler: {},
    tokens: {},
  } as unknown as Deps;
}

describe("api", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer(fakeDeps());
  });
  afterAll(() => app.close());
  beforeEach(() => {
    state.databaseUp = true;
    state.indexerError = null;
    state.payoutInputs = [];
  });

  const payout = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: "/v1/payouts", headers: { ...auth, ...headers }, payload: body });

  describe("health", () => {
    it("is public and 200 when everything works", async () => {
      const res = await app.inject({ method: "GET", url: "/health" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, database: true, indexer: { lagLedgers: 0 } });
    });

    it("is 503 when the database is unreachable", async () => {
      state.databaseUp = false;
      const res = await app.inject({ method: "GET", url: "/health" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ ok: false, database: false });
    });

    it("is 503 when the last indexer run failed", async () => {
      state.indexerError = "rpc timeout";
      const res = await app.inject({ method: "GET", url: "/health" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toMatchObject({ ok: false, database: true, indexer: { lastError: "rpc timeout" } });
    });
  });

  describe("authentication", () => {
    it("rejects requests without an API key", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/addresses/" + omnibus });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe("unauthorized");
    });

    it("rejects a wrong key, including one that only differs in length", async () => {
      for (const key of ["wrong", API_KEY + "x", API_KEY.slice(0, -1) + "X"]) {
        const res = await app.inject({
          method: "GET",
          url: "/v1/addresses/" + omnibus,
          headers: { authorization: `Bearer ${key}` },
        });
        expect(res.statusCode).toBe(401);
      }
    });

    it("stops a client that keeps guessing, but not other clients or the right key from them", async () => {
      const guess = (remoteAddress: string, key: string) =>
        app.inject({ method: "GET", url: "/v1/tokens", remoteAddress, headers: { authorization: `Bearer ${key}` } });

      for (let i = 0; i < 10; i++) expect((await guess("10.0.0.9", `wrong-${i}`)).statusCode).toBe(401);
      const blocked = await guess("10.0.0.9", "wrong-again");
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error.code).toBe("too_many_attempts");
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
      // Even the right key is refused from the blocked address while it is blocked...
      expect((await guess("10.0.0.9", API_KEY)).statusCode).toBe(429);
      // ...but other clients are unaffected.
      expect((await guess("10.0.0.10", API_KEY)).statusCode).not.toBe(401);
      expect((await guess("10.0.0.10", API_KEY)).statusCode).not.toBe(429);
    });

    it("rejects the key without the Bearer scheme", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/v1/addresses/" + omnibus,
        headers: { authorization: API_KEY },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe("errors", () => {
    it("maps a service not-found to 404 with its code", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/customers/7", headers: auth });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: "not_found", message: "customer 7 not found" } });
    });

    it("rejects a sub-account id that isn't a u64", async () => {
      for (const id of ["-1", "abc", "18446744073709551616"]) {
        const res = await app.inject({ method: "GET", url: `/v1/customers/${id}`, headers: auth });
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe("invalid_request");
      }
    });
  });

  describe("journal export", () => {
    it("requires the API key", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/customers/1/entries.csv" });
      expect(res.statusCode).toBe(401);
    });

    it("is 404 for a customer that does not exist", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/customers/9/entries.csv", headers: auth });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("not_found");
    });
  });

  describe("addresses", () => {
    it("explains a W address of the omnibus account", async () => {
      const res = await app.inject({
        method: "GET",
        url: `/v1/addresses/${customerAddress(omnibus, 42n)}`,
        headers: auth,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ belongsToOmnibus: true, subId: "42", suspense: false, customer: null });
    });

    it("says a plain account is not ours", async () => {
      const res = await app.inject({ method: "GET", url: `/v1/addresses/${randomAccount()}`, headers: auth });
      expect(res.json()).toMatchObject({ belongsToOmnibus: false, subId: null });
    });

    it("rejects text that isn't an address", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/addresses/hello", headers: auth });
      expect(res.statusCode).toBe(400);
    });
  });

  describe("payouts", () => {
    const valid = () => ({ subId: "1", token, destination: randomAccount(), amount: "1000" });

    it("requires an idempotency key", async () => {
      const res = await payout(valid());
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toContain("Idempotency-Key");
      expect(state.payoutInputs).toHaveLength(0);
    });

    it("prefers the Idempotency-Key header over the body field", async () => {
      const res = await payout({ ...valid(), idempotencyKey: "from-body" }, { "idempotency-key": "from-header" });
      expect(res.statusCode).toBe(201);
      expect(state.payoutInputs[0]).toMatchObject({ idempotencyKey: "from-header", subId: 1n, amount: 1000n });
    });

    it("refuses tokens the backend doesn't watch", async () => {
      const res = await payout({ ...valid(), token: randomContract(), idempotencyKey: "k" });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.message).toContain("is not watched");
    });

    it("refuses zero, negative and fractional amounts", async () => {
      for (const amount of ["0", "-5", "1.5", 1.5]) {
        const res = await payout({ ...valid(), amount, idempotencyKey: "k" });
        expect(res.statusCode).toBe(400);
      }
      expect(state.payoutInputs).toHaveLength(0);
    });

    it("returns 404 for an unknown payout", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/payouts/nope", headers: auth });
      expect(res.statusCode).toBe(404);
    });
  });
});

describe("openapi description", () => {
  it("documents exactly the routes the server registers", async () => {
    const { readFile } = await import("node:fs/promises");
    const doc = await readFile(new URL("../docs/openapi.yaml", import.meta.url), "utf8");

    // Two-space keys under `paths:` are paths, four-space keys are methods.
    const documented = new Set<string>();
    let path = "";
    let inPaths = false;
    for (const line of doc.split("\n")) {
      if (/^\S/.test(line)) inPaths = line.startsWith("paths:");
      if (!inPaths) continue;
      const route = /^ {2}(\/\S*):\s*$/.exec(line);
      if (route) path = route[1]!.replace(/\{(\w+)\}/g, ":$1");
      const method = /^ {4}(get|post|put|delete):\s*$/.exec(line);
      if (method && path) documented.add(`${method[1]!.toUpperCase()} ${path}`);
    }

    const registered = new Set<string>();
    const app = await buildServer(fakeDeps(), (method, url) => {
      if (method !== "HEAD" && method !== "OPTIONS") registered.add(`${method} ${url}`);
    });
    await app.ready();
    await app.close();

    expect([...registered].filter((r) => !documented.has(r))).toEqual([]);
    expect([...documented].filter((d) => !registered.has(d))).toEqual([]);
    expect(documented.size).toBeGreaterThan(20);
  });
});
