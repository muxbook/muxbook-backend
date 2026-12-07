/**
 * The payout service against a real Postgres and a fake chain: balance
 * checks, idempotency, and what happens when the chain call fails or its
 * outcome is unknown. Set TEST_DATABASE_URL to a database the tests may wipe.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";

import { migrate } from "../src/db/migrate.js";
import { createPool, withTransaction, type Pool } from "../src/db/pool.js";
import { applyEvent, availableBalance } from "../src/ledger/journal.js";
import { Payouts, referenceFor } from "../src/services/payouts.js";
import type { Chain, TokenPolicy } from "../src/stellar/chain.js";
import { ChainError, OutcomeUnknownError } from "../src/stellar/contractErrors.js";
import { decodeEvent } from "../src/stellar/events.js";
import { addr, i128, randomAccount, randomContract, rawEvent, sym, u64, struct } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("payouts (postgres, fake chain)", () => {
  let pool: Pool;
  const omnibus = randomContract();
  const token = randomContract();
  const tokens = new Set([token]);
  const destination = randomAccount();

  let policy: TokenPolicy | null;
  let calls: { method: string }[];
  let nextPayoutId: bigint;
  let outcome: () => Promise<{ hash: string; ledger: number; returnValue: unknown }>;

  const chain = {
    omnibusId: omnibus,
    policy: async () => policy,
    invokeAsAccount: async (method: string) => {
      calls.push({ method });
      return outcome();
    },
  } as unknown as Chain;

  const deposit = async (subId: bigint, amount: bigint) => {
    const raw = rawEvent(
      token,
      [sym("transfer"), addr(randomAccount()), addr(omnibus), sym("native")],
      struct({ amount: i128(amount), to_muxed_id: u64(subId) }),
    );
    await withTransaction(pool, async (client) => {
      await applyEvent(client, raw, decodeEvent(raw, omnibus, tokens)!, { webhooks: false });
    });
  };

  const payouts = () => new Payouts(pool, chain, [Keypair.random()], tokens, false);
  const request = (key: string, amount: bigint, extra: Record<string, unknown> = {}) => ({
    idempotencyKey: key,
    subId: 1n,
    token,
    destination,
    amount,
    ...extra,
  });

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
    policy = { maxPerPayout: 1_000n, dailyLimit: 10_000n, delayAbove: 500n, delaySeconds: 60n };
    calls = [];
    nextPayoutId = 7n;
    // Like the contract, hand out a new payout id and a new transaction hash per call.
    outcome = async () => {
      const id = nextPayoutId++;
      return { hash: id.toString(16).padStart(64, "a"), ledger: 10, returnValue: id };
    };
    await deposit(1n, 2_000n);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("submits an immediate payout and reserves the funds", async () => {
    const created = await payouts().create(request("k1", 300n));
    expect(calls).toEqual([{ method: "payout" }]);
    expect(created).toMatchObject({ state: "submitted", mode: "immediate", chainPayoutId: "7", txHash: "7".padStart(64, "a") });
    expect(created.reference).toBe(referenceFor("k1"));
    // Not yet in the ledger (the event hasn't been indexed), but reserved.
    expect(await availableBalance(pool, 1n, token)).toBe(1_700n);
  });

  it("queues payouts above the timelock threshold, or when asked", async () => {
    expect((await payouts().create(request("big", 800n))).mode).toBe("queued");
    expect((await payouts().create(request("forced", 10n, { forceQueue: true }))).mode).toBe("queued");
    expect(calls.map((c) => c.method)).toEqual(["queue_payout", "queue_payout"]);
  });

  it("refuses more than the sub-account's available balance, counting payouts in flight", async () => {
    await payouts().create(request("a", 900n));
    await payouts().create(request("b", 900n));
    await expect(payouts().create(request("c", 300n))).rejects.toMatchObject({ status: 422, code: "insufficient_balance" });
    expect(calls).toHaveLength(2);
  });

  it("returns the original request when the same key is repeated", async () => {
    const first = await payouts().create(request("same", 100n));
    const again = await payouts().create(request("same", 100n));
    expect(again.id).toBe(first.id);
    expect(calls).toHaveLength(1);
  });

  it("rejects a key reused for a different payout", async () => {
    await payouts().create(request("reused", 100n));
    await expect(payouts().create(request("reused", 200n))).rejects.toMatchObject({ status: 409, code: "idempotency_key_reused" });
  });

  it("checks the on-chain policy before touching the chain", async () => {
    await expect(payouts().create(request("over", 1_001n))).rejects.toMatchObject({ code: "above_max_per_payout" });
    policy = null;
    await expect(payouts().create(request("none", 10n))).rejects.toMatchObject({ code: "token_not_enabled" });
    expect(calls).toHaveLength(0);
  });

  it("validates the request itself", async () => {
    const bad = [
      request("", 10n),
      request("k", 0n),
      request("k", 10n, { destination: "nonsense" }),
      request("k", 10n, { token: randomContract() }),
      request("k", 10n, { destination: omnibus }),
    ];
    for (const input of bad) await expect(payouts().create(input)).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  it("marks a payout failed, and frees the funds, when the chain rejects it", async () => {
    outcome = async () => {
      throw new ChainError("HostError: Error(Contract, #20)");
    };
    const failed = await payouts().create(request("rejected", 400n));
    expect(failed.state).toBe("failed");
    expect(failed.error).toBeTruthy();
    expect(await availableBalance(pool, 1n, token)).toBe(2_000n);
  });

  it("keeps the funds reserved when the outcome is unknown", async () => {
    outcome = async () => {
      throw new OutcomeUnknownError("bb".repeat(32), "timed out");
    };
    const unknown = await payouts().create(request("unknown", 400n));
    expect(unknown).toMatchObject({ state: "submitted", txHash: "bb".repeat(32) });
    expect(await availableBalance(pool, 1n, token)).toBe(1_600n);
  });

  it("only cancels or executes queued payouts", async () => {
    const sent = await payouts().create(request("imm", 100n));
    await expect(payouts().cancel(sent.id)).rejects.toMatchObject({ status: 409, code: "not_queued" });
    await expect(payouts().execute(sent.id)).rejects.toMatchObject({ status: 409, code: "not_queued" });
    await expect(payouts().get("not-a-uuid")).rejects.toMatchObject({ status: 404 });
  });
});
