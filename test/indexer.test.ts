/**
 * The indexer against a real Postgres and a fake Stellar RPC: window
 * boundaries, resuming, idempotency, failed calls and error recovery. Set
 * TEST_DATABASE_URL to a database the tests may wipe.
 */
import type { rpc, xdr } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { migrate } from "../src/db/migrate.js";
import { createPool, type Pool } from "../src/db/pool.js";
import { eventFilters, Indexer } from "../src/indexer/indexer.js";
import { subBalance } from "../src/ledger/journal.js";
import type { Chain } from "../src/stellar/chain.js";
import { addr, i128, randomAccount, randomContract, struct, sym, u64 } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;

describe("eventFilters", () => {
  it("asks for every omnibus event and only the watched tokens' deposit-shaped events", () => {
    const omnibus = randomContract();
    const [a, b] = [randomContract(), randomContract()];
    const [own, tokens] = eventFilters(omnibus, [a, b]);
    expect(own).toEqual({ type: "contract", contractIds: [omnibus] });
    expect(tokens!.contractIds).toEqual([a, b]);
    expect(tokens!.topics).toHaveLength(3);
    // transfer has a wildcard for the sender; mint and clawback don't have one.
    expect(tokens!.topics![0]).toHaveLength(4);
    expect(tokens!.topics![0]![1]).toBe("*");
    expect(tokens!.topics![1]).toHaveLength(3);
    for (const t of tokens!.topics!) expect(t.at(-1)).toBe("**");
  });
});

describe.skipIf(!url)("indexer (postgres, fake rpc)", () => {
  let pool: Pool;
  const omnibus = randomContract();
  const token = randomContract();
  const START = 1_000;

  let latest: number;
  let requests: rpc.Server.GetEventsRequest[];
  let eventsAt: Map<number, rpc.Api.EventResponse[]>;
  let failNext: Error | null;

  const response = (ledger: number, seq: number, kind: "ok" | "failed", subId: bigint, amount: bigint): rpc.Api.EventResponse =>
    ({
      id: `${String(ledger).padStart(19, "0")}-${String(seq).padStart(10, "0")}`,
      type: "contract",
      ledger,
      ledgerClosedAt: "2026-12-08T00:00:00Z",
      transactionIndex: 0,
      operationIndex: 0,
      txHash: `${ledger}`.padStart(64, "0"),
      contractId: { contractId: () => token },
      topic: [sym("transfer"), addr(randomAccount()), addr(omnibus), sym("native")] as xdr.ScVal[],
      value: struct({ amount: i128(amount), to_muxed_id: u64(subId) }),
      inSuccessfulContractCall: kind === "ok",
    }) as unknown as rpc.Api.EventResponse;

  const put = (event: rpc.Api.EventResponse) => eventsAt.set(event.ledger, [...(eventsAt.get(event.ledger) ?? []), event]);

  const chain = {
    omnibusId: omnibus,
    latestLedger: async () => latest,
    server: {
      getEvents: async (request: rpc.Server.GetEventsRequest) => {
        requests.push(request);
        if (failNext) {
          const error = failNext;
          failNext = null;
          throw error;
        }
        const from = (request as { startLedger: number }).startLedger;
        const end = (request as { endLedger: number }).endLedger;
        const events = [...eventsAt.entries()].filter(([l]) => l >= from && l < end).sort(([x], [y]) => x - y).flatMap(([, e]) => e);
        return { events, cursor: "c", latestLedger: latest };
      },
    },
  } as unknown as Chain;

  const indexer = () => new Indexer(pool, chain, [token], START, false);
  const storedLedger = async () => (await pool.query("select last_ledger from indexer_state where id = 1")).rows[0]?.last_ledger ?? null;

  beforeAll(async () => {
    pool = createPool(url!);
    await pool.query("drop schema public cascade; create schema public;");
    await migrate(pool);
  });

  beforeEach(async () => {
    await pool.query(
      `truncate postings, journal_entries, chain_events, customers, payout_requests,
                book_transfer_requests, webhook_deliveries, reconciliations, indexer_state restart identity cascade`,
    );
    latest = START + 10;
    requests = [];
    eventsAt = new Map();
    failNext = null;
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("starts at the configured ledger, reads up to the tip and records its progress", async () => {
    put(response(START, 1, "ok", 1n, 500n));
    put(response(START + 4, 1, "ok", 2n, 70n));

    expect(await indexer().catchUp()).toBe(latest);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ startLedger: START, endLedger: latest + 1 }); // endLedger is exclusive
    expect(await storedLedger()).toBe(latest);
    expect(await subBalance(pool, 1n, token)).toBe(500n);
    expect(await subBalance(pool, 2n, token)).toBe(70n);
  });

  it("reads long ranges in windows of 1000 ledgers", async () => {
    latest = START + 2_499;
    put(response(START + 1_500, 1, "ok", 1n, 9n));
    await indexer().catchUp();
    expect(requests.map((r) => [(r as { startLedger: number }).startLedger, (r as { endLedger: number }).endLedger])).toEqual([
      [START, START + 1_000],
      [START + 1_000, START + 2_000],
      [START + 2_000, START + 2_500],
    ]);
    expect(await subBalance(pool, 1n, token)).toBe(9n);
  });

  it("resumes after the last stored ledger and applies each event once", async () => {
    put(response(START + 2, 1, "ok", 1n, 100n));
    await indexer().catchUp();

    latest += 5;
    requests = [];
    put(response(START + 12, 1, "ok", 1n, 25n));
    await indexer().catchUp();
    expect(requests[0]).toMatchObject({ startLedger: START + 11 });
    expect(await subBalance(pool, 1n, token)).toBe(125n);

    // Nothing new: no request, no change.
    requests = [];
    await indexer().catchUp();
    expect(requests).toHaveLength(0);
    expect(await subBalance(pool, 1n, token)).toBe(125n);
  });

  it("ignores events from failed contract calls", async () => {
    put(response(START + 1, 1, "failed", 1n, 999n));
    put(response(START + 1, 2, "ok", 1n, 1n));
    await indexer().catchUp();
    expect(await subBalance(pool, 1n, token)).toBe(1n);
  });

  it("keeps its position when the RPC fails, reports the error and recovers", async () => {
    put(response(START + 3, 1, "ok", 1n, 40n));
    const idx = indexer();
    failNext = new Error("rpc timeout");

    await expect(idx.catchUp()).rejects.toThrow("rpc timeout");
    expect(await storedLedger()).toBeNull();
    expect(idx.getStatus().lastError).toBe("rpc timeout");

    expect(await idx.catchUp()).toBe(latest);
    expect(idx.getStatus()).toMatchObject({ lastError: null, lagLedgers: 0, lastLedger: latest, latestLedger: latest });
    expect(await subBalance(pool, 1n, token)).toBe(40n);
  });

  it("does not lose a window when one fails in the middle of a long range", async () => {
    latest = START + 1_999;
    put(response(START + 10, 1, "ok", 1n, 5n));
    put(response(START + 1_100, 1, "ok", 1n, 6n));
    const idx = indexer();
    await idx.catchUp(); // reads both windows
    expect(await subBalance(pool, 1n, token)).toBe(11n);

    await pool.query("truncate postings, journal_entries, chain_events, indexer_state cascade");
    requests = [];
    // First window succeeds, second throws: progress is kept for the first.
    let calls = 0;
    const flaky = {
      ...chain,
      server: {
        getEvents: async (r: rpc.Server.GetEventsRequest) => {
          calls += 1;
          if (calls === 2) throw new Error("second window failed");
          return (chain as unknown as { server: { getEvents: (r: unknown) => Promise<unknown> } }).server.getEvents(r);
        },
      },
    } as unknown as Chain;
    await expect(new Indexer(pool, flaky, [token], START, false).catchUp()).rejects.toThrow("second window");
    expect(await storedLedger()).toBe(START + 999);
    expect(await subBalance(pool, 1n, token)).toBe(5n);

    // The next run starts at the second window and finishes.
    await indexer().catchUp();
    expect(await subBalance(pool, 1n, token)).toBe(11n);
  });

  it("runs overlapping catch-ups one after another", async () => {
    put(response(START + 1, 1, "ok", 1n, 3n));
    const idx = indexer();
    const [a, b] = await Promise.all([idx.catchUp(), idx.catchUp()]);
    expect([a, b]).toEqual([latest, latest]);
    // The second run found nothing left to do.
    expect(requests).toHaveLength(1);
    expect(await subBalance(pool, 1n, token)).toBe(3n);
  });
});
