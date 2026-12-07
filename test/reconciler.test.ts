/**
 * The reconciler against a real Postgres, with a fake chain and indexer so
 * the ledger numbers can be controlled. Set TEST_DATABASE_URL to a database
 * the tests may wipe.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { migrate } from "../src/db/migrate.js";
import { createPool, withTransaction, type Pool } from "../src/db/pool.js";
import type { Indexer } from "../src/indexer/indexer.js";
import { applyEvent } from "../src/ledger/journal.js";
import { Reconciler } from "../src/services/reconciler.js";
import type { Chain } from "../src/stellar/chain.js";
import { decodeEvent } from "../src/stellar/events.js";
import { addr, i128, randomAccount, randomContract, rawEvent, struct, sym, u64 } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("reconciler (postgres, fake chain)", () => {
  let pool: Pool;
  const omnibus = randomContract();
  const token = randomContract();
  const tokens = new Set([token]);

  /** What the fake indexer reports and what each balance read returns, in order. */
  let indexedLedgers: number[];
  let reads: { balance: bigint; ledger: number }[] | Error;
  let reconciler: Reconciler;

  const indexer = { catchUp: async () => indexedLedgers.shift() ?? 100 } as unknown as Indexer;
  const chain = {
    tokenBalance: async () => {
      if (reads instanceof Error) throw reads;
      return reads.shift() ?? { balance: 0n, ledger: 100 };
    },
  } as unknown as Chain;

  const deposit = async (subId: bigint | null, amount: bigint) => {
    const raw = rawEvent(
      token,
      [sym("transfer"), addr(randomAccount()), addr(omnibus), sym("native")],
      subId === null ? i128(amount) : struct({ amount: i128(amount), to_muxed_id: u64(subId) }),
    );
    await withTransaction(pool, async (client) => {
      await applyEvent(client, raw, decodeEvent(raw, omnibus, tokens)!, { webhooks: false });
    });
  };

  beforeAll(async () => {
    pool = createPool(url!);
    await pool.query("drop schema public cascade; create schema public;");
    await migrate(pool);
  });

  beforeEach(async () => {
    await pool.query(
      `truncate postings, journal_entries, chain_events, customers, payout_requests,
                book_transfer_requests, webhook_deliveries, reconciliations restart identity cascade`,
    );
    indexedLedgers = [];
    reads = [];
    reconciler = new Reconciler(pool, chain, indexer, [token], true);
    await deposit(1n, 700n);
    await deposit(null, 300n);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("matches when the chain balance equals the ledger at the same ledger", async () => {
    indexedLedgers = [100];
    reads = [{ balance: 1_000n, ledger: 100 }];
    const result = await reconciler.run(token);
    expect(result).toMatchObject({ status: "matched", ledgerBalance: "1000", chainBalance: "1000", difference: "0", detail: null });
    expect(result.indexedLedger).toBe(100);
  });

  it("reports a mismatch with the difference, and queues a webhook for it", async () => {
    indexedLedgers = [100];
    reads = [{ balance: 1_250n, ledger: 100 }];
    const result = await reconciler.run(token);
    expect(result).toMatchObject({ status: "mismatch", difference: "250" });
    expect(result.detail).toContain("250 more");

    const hooks = await pool.query("select event_type from webhook_deliveries");
    expect(hooks.rows).toEqual([{ event_type: "reconciliation.mismatch" }]);
  });

  it("reports a shortfall as a negative difference", async () => {
    indexedLedgers = [100];
    reads = [{ balance: 900n, ledger: 100 }];
    expect(await reconciler.run(token)).toMatchObject({ status: "mismatch", difference: "-100" });
  });

  it("retries when a ledger closes between indexing and reading", async () => {
    indexedLedgers = [100, 101];
    reads = [
      { balance: 1_000n, ledger: 101 }, // read raced ahead of the index
      { balance: 1_000n, ledger: 101 }, // second attempt lines up
    ];
    const result = await reconciler.run(token);
    expect(result).toMatchObject({ status: "matched", indexedLedger: 101 });
  });

  it("never claims a match when the ledgers never line up", async () => {
    indexedLedgers = [100, 101, 102];
    reads = [
      { balance: 1_000n, ledger: 101 },
      { balance: 1_000n, ledger: 102 },
      { balance: 1_000n, ledger: 103 },
    ];
    const result = await reconciler.run(token);
    expect(result.status).toBe("indexer_behind");
    expect(result.detail).toContain("103");
    // No webhook for a comparison that was not made.
    expect((await pool.query("select 1 from webhook_deliveries")).rowCount).toBe(0);
  });

  it("records an error, not a mismatch, when the chain cannot be read", async () => {
    reads = new Error("rpc unavailable");
    const result = await reconciler.run(token);
    expect(result).toMatchObject({ status: "error", chainBalance: null, difference: null, ledgerBalance: "1000" });
    expect(result.detail).toBe("rpc unavailable");
  });

  it("flags overdrawn sub-accounts even when the totals match", async () => {
    // A payout the ledger booked for a customer who held nothing: sub:5 is
    // debited (so it is owed less than zero) and the account is credited.
    await withTransaction(pool, async (client) => {
      await client.query(
        `insert into chain_events (id, ledger, closed_at, tx_hash, contract_id, kind, body)
         values ('overdraw-1', 1, now(), 'ab', $1, 'payout_sent', '{}')`,
        [omnibus],
      );
      const journal = await client.query<{ id: string }>(
        "insert into journal_entries (chain_event_id, kind, token, description) values ('overdraw-1', 'payout_sent', $1, 'test') returning id",
        [token],
      );
      await client.query(
        "insert into postings (entry_id, account, token, amount) values ($1, 'sub:5', $2, 50), ($1, 'onchain', $2, -50)",
        [journal.rows[0]!.id, token],
      );
    });
    indexedLedgers = [100];
    reads = [{ balance: 950n, ledger: 100 }];
    const result = await reconciler.run(token);
    expect(result.status).toBe("matched");
    expect(result.detail).toContain("1 sub-account(s) are overdrawn");
  });

  it("keeps every result and reports the latest per token", async () => {
    indexedLedgers = [100, 101];
    reads = [{ balance: 1_000n, ledger: 100 }, { balance: 1_001n, ledger: 101 }];
    await reconciler.run(token);
    await reconciler.run(token);
    expect((await reconciler.list(10)).map((r) => r.status)).toEqual(["mismatch", "matched"]);
    expect((await reconciler.latest()).map((r) => r.status)).toEqual(["mismatch"]);
  });
});
