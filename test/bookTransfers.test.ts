/** Book transfers against a real Postgres and a fake chain (TEST_DATABASE_URL, wiped). */
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { migrate } from "../src/db/migrate.js";
import { createPool, withTransaction, type Pool } from "../src/db/pool.js";
import { applyEvent, availableBalance } from "../src/ledger/journal.js";
import { BookTransfers, bookReferenceFor } from "../src/services/bookTransfers.js";
import { Customers } from "../src/services/customers.js";
import type { Chain } from "../src/stellar/chain.js";
import { ChainError, OutcomeUnknownError } from "../src/stellar/contractErrors.js";
import { decodeEvent } from "../src/stellar/events.js";
import { addr, i128, randomAccount, randomContract, rawEvent, struct, sym, u64 } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("book transfers (postgres, fake chain)", () => {
  let pool: Pool;
  const omnibus = randomContract();
  const token = randomContract();
  let calls: number;
  let outcome: () => Promise<{ hash: string; ledger: number; returnValue: unknown }>;

  const chain = {
    omnibusId: omnibus,
    invokeAsAccount: async () => {
      calls += 1;
      return outcome();
    },
  } as unknown as Chain;

  const deposit = (subId: bigint | null, amount: bigint) => {
    const raw = rawEvent(
      token,
      [sym("transfer"), addr(randomAccount()), addr(omnibus), sym("native")],
      subId === null ? i128(amount) : struct({ amount: i128(amount), to_muxed_id: u64(subId) }),
    );
    return withTransaction(pool, async (client) => {
      await applyEvent(client, raw, decodeEvent(raw, omnibus, new Set([token]))!, { webhooks: false });
    });
  };

  const transfers = () => new BookTransfers(pool, chain, [Keypair.random()], new Set([token]));
  const request = (key: string, fromSub: bigint, toSub: bigint, amount: bigint) => ({ idempotencyKey: key, fromSub, toSub, token, amount });

  beforeAll(async () => {
    pool = createPool(url!);
    await pool.query("drop schema public cascade; create schema public;");
    await migrate(pool);
  });

  beforeEach(async () => {
    await pool.query(
      `truncate postings, journal_entries, chain_events, customers, payout_requests,
                book_transfer_requests, webhook_deliveries, reconciliations restart identity cascade;
       alter sequence customer_sub_id_seq restart with 1;`,
    );
    calls = 0;
    outcome = async () => ({ hash: "cd".repeat(32), ledger: 5, returnValue: null });
    const customers = new Customers(pool, omnibus);
    await customers.create({ label: "One" });
    await customers.create({ label: "Two" });
    await deposit(1n, 1_000n);
    await deposit(null, 400n);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("submits a transfer and reserves the amount on the sender", async () => {
    const t = await transfers().create(request("t1", 1n, 2n, 300n));
    expect(t).toMatchObject({ state: "submitted", fromSub: "1", toSub: "2", amount: "300", txHash: "cd".repeat(32) });
    expect(t.reference).toBe(bookReferenceFor("t1"));
    expect(await availableBalance(pool, 1n, token)).toBe(700n);
  });

  it("assigns suspense funds to a customer", async () => {
    const t = await transfers().create(request("assign", 0n, 2n, 400n));
    expect(t.state).toBe("submitted");
    expect(await availableBalance(pool, 0n, token)).toBe(0n);
  });

  it("refuses more than the sender's available balance, counting transfers in flight", async () => {
    await transfers().create(request("a", 1n, 2n, 800n));
    await expect(transfers().create(request("b", 1n, 2n, 300n))).rejects.toMatchObject({ status: 422, code: "insufficient_balance" });
    expect(calls).toBe(1);
  });

  it("only moves funds to registered customers or back to suspense", async () => {
    await expect(transfers().create(request("x", 1n, 99n, 10n))).rejects.toMatchObject({ status: 422, code: "unknown_customer" });
    expect((await transfers().create(request("y", 1n, 0n, 10n))).state).toBe("submitted");
  });

  it("validates the request", async () => {
    for (const bad of [request("", 1n, 2n, 5n), request("k", 1n, 1n, 5n), request("k", 1n, 2n, 0n), { ...request("k", 1n, 2n, 5n), token: randomContract() }]) {
      await expect(transfers().create(bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toBe(0);
  });

  it("is idempotent, and rejects a reused key with different parameters", async () => {
    const first = await transfers().create(request("same", 1n, 2n, 100n));
    expect((await transfers().create(request("same", 1n, 2n, 100n))).id).toBe(first.id);
    expect(calls).toBe(1);
    await expect(transfers().create(request("same", 1n, 2n, 101n))).rejects.toMatchObject({ status: 409 });
  });

  it("fails the request when the chain rejects it, and keeps it when the outcome is unknown", async () => {
    outcome = async () => {
      throw new ChainError("HostError: Error(Contract, #22)");
    };
    expect((await transfers().create(request("rej", 1n, 2n, 50n))).state).toBe("failed");
    expect(await availableBalance(pool, 1n, token)).toBe(1_000n);

    outcome = async () => {
      throw new OutcomeUnknownError("ee".repeat(32), "timed out");
    };
    expect(await transfers().create(request("unk", 1n, 2n, 50n))).toMatchObject({ state: "submitted", txHash: "ee".repeat(32) });
    expect(await availableBalance(pool, 1n, token)).toBe(950n);
  });

  it("expires stale requests only once the indexer has caught up", async () => {
    const t = await transfers().create(request("old", 1n, 2n, 100n));
    await pool.query("update book_transfer_requests set updated_at = now() - interval '11 minutes' where id = $1", [t.id]);

    expect(await transfers().expireStale(false)).toBe(0);
    expect((await transfers().get(t.id)).state).toBe("submitted");
    expect(await transfers().expireStale(true)).toBe(1);
    expect((await transfers().get(t.id)).state).toBe("failed");
    expect(await availableBalance(pool, 1n, token)).toBe(1_000n);
  });
});
