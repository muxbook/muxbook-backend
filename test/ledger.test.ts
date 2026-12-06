/**
 * Ledger integration tests against a real Postgres database.
 * Set TEST_DATABASE_URL to a database the tests may wipe.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { migrate } from "../src/db/migrate.js";
import { createPool, withTransaction, type Pool } from "../src/db/pool.js";
import { accountBalance, applyEvent, availableBalance, subBalance } from "../src/ledger/journal.js";
import { tokenTotals } from "../src/ledger/queries.js";
import { Customers } from "../src/services/customers.js";
import { decodeEvent, type RawEvent } from "../src/stellar/events.js";
import { addr, i128, randomAccount, randomContract, rawEvent, ref, struct, sym, u64 } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("ledger (postgres)", () => {
  let pool: Pool;
  const omnibus = randomContract();
  const token = randomContract();
  const tokens = new Set([token]);

  const apply = (raw: RawEvent) =>
    withTransaction(pool, async (client) => {
      const event = decodeEvent(raw, omnibus, tokens);
      if (!event) throw new Error("event did not decode");
      return applyEvent(client, raw, event, { webhooks: true });
    });

  const deposit = (subId: bigint | null, amount: bigint) =>
    rawEvent(
      token,
      [sym("transfer"), addr(randomAccount()), addr(omnibus), sym("native")],
      subId === null ? i128(amount) : struct({ amount: i128(amount), to_muxed_id: u64(subId) }),
    );

  const omnibusEvent = (name: string, topics: ReturnType<typeof u64>[], fields: Parameters<typeof struct>[0]) =>
    rawEvent(omnibus, [sym(name), addr(token), ...topics], struct(fields));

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
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("credits W-address deposits to their sub-accounts and plain deposits to suspense", async () => {
    await apply(deposit(1n, 500n));
    await apply(deposit(2n, 300n));
    await apply(deposit(null, 40n));

    expect(await subBalance(pool, 1n, token)).toBe(500n);
    expect(await subBalance(pool, 2n, token)).toBe(300n);
    expect(await subBalance(pool, 0n, token)).toBe(40n);
    expect(await accountBalance(pool, "onchain", token)).toBe(840n);

    const [totals] = await tokenTotals(pool, [token]);
    expect(totals).toMatchObject({ onchain: "840", subAccounts: "800", suspense: "40", pending: "0" });
  });

  it("applies each event once", async () => {
    const event = deposit(1n, 100n);
    expect(await apply(event)).toBe(true);
    expect(await apply(event)).toBe(false);
    expect(await subBalance(pool, 1n, token)).toBe(100n);
  });

  it("follows a payout through queue, cancel, and send", async () => {
    await apply(deposit(1n, 1000n));

    // Immediate payout.
    await apply(
      omnibusEvent("payout_sent", [u64(1n)], {
        id: u64(1n),
        to: addr(randomAccount()),
        amount: i128(100n),
        reference: ref(1),
      }),
    );
    expect(await subBalance(pool, 1n, token)).toBe(900n);
    expect(await accountBalance(pool, "onchain", token)).toBe(900n);

    // Queued, then cancelled: the funds come back.
    await apply(
      omnibusEvent("payout_queued", [u64(1n)], {
        id: u64(2n),
        to: addr(randomAccount()),
        amount: i128(400n),
        reference: ref(2),
        release_at: u64(2_000_000_000n),
      }),
    );
    expect(await subBalance(pool, 1n, token)).toBe(500n);
    expect(await accountBalance(pool, "pending", token)).toBe(400n);
    await apply(omnibusEvent("payout_cancelled", [u64(1n)], { id: u64(2n), amount: i128(400n) }));
    expect(await subBalance(pool, 1n, token)).toBe(900n);
    expect(await accountBalance(pool, "pending", token)).toBe(0n);

    // Queued, then executed: sent from pending.
    await apply(
      omnibusEvent("payout_queued", [u64(1n)], {
        id: u64(3n),
        to: addr(randomAccount()),
        amount: i128(250n),
        reference: ref(3),
        release_at: u64(2_000_000_000n),
      }),
    );
    await apply(
      omnibusEvent("payout_sent", [u64(1n)], {
        id: u64(3n),
        to: addr(randomAccount()),
        amount: i128(250n),
        reference: ref(3),
      }),
    );
    expect(await subBalance(pool, 1n, token)).toBe(650n);
    expect(await accountBalance(pool, "pending", token)).toBe(0n);
    expect(await accountBalance(pool, "onchain", token)).toBe(650n);
  });

  it("moves suspense funds to a customer with a book transfer", async () => {
    await apply(deposit(null, 70n));
    await apply(
      rawEvent(
        omnibus,
        [sym("book_transfer"), addr(token)],
        struct({ from_sub: u64(0n), to_sub: u64(5n), amount: i128(70n), reference: ref(9) }),
      ),
    );
    expect(await subBalance(pool, 0n, token)).toBe(0n);
    expect(await subBalance(pool, 5n, token)).toBe(70n);
    expect(await accountBalance(pool, "onchain", token)).toBe(70n);
  });

  it("records clawbacks against the clawback account", async () => {
    await apply(deposit(1n, 100n));
    await apply(rawEvent(token, [sym("clawback"), addr(omnibus), sym("native")], i128(30n)));
    expect(await accountBalance(pool, "onchain", token)).toBe(70n);
    expect(await accountBalance(pool, "clawback", token)).toBe(30n);
    expect(await subBalance(pool, 1n, token)).toBe(100n);
  });

  it("settles the matching payout request and writes webhooks", async () => {
    await apply(deposit(1n, 100n));
    const reference = "11".repeat(32);
    await pool.query(
      `insert into payout_requests (idempotency_key, sub_id, token, destination, amount, reference, mode, state)
       values ('k1', 1, $1, $2, 60, $3, 'immediate', 'submitted')`,
      [token, randomAccount(), reference],
    );
    expect(await availableBalance(pool, 1n, token)).toBe(40n);

    await apply(
      omnibusEvent("payout_sent", [u64(1n)], {
        id: u64(7n),
        to: addr(randomAccount()),
        amount: i128(60n),
        reference: ref(0x11),
      }),
    );
    const row = await pool.query("select state, chain_payout_id from payout_requests where idempotency_key = 'k1'");
    expect(row.rows[0]).toEqual({ state: "sent", chain_payout_id: "7" });
    // Settled: no longer in flight, and the ledger has the debit.
    expect(await availableBalance(pool, 1n, token)).toBe(40n);

    const hooks = await pool.query("select event_type from webhook_deliveries order by id");
    expect(hooks.rows.map((r) => r.event_type)).toEqual(["deposit.received", "payout.sent"]);
  });

  it("keeps the queue and cancel transactions of a cancelled payout", async () => {
    await apply(deposit(1n, 500n));
    const reference = "22".repeat(32);
    await pool.query(
      `insert into payout_requests (idempotency_key, sub_id, token, destination, amount, reference, mode, state)
       values ('k2', 1, $1, $2, 300, $3, 'queued', 'submitted')`,
      [token, randomAccount(), reference],
    );

    const queued = omnibusEvent("payout_queued", [u64(1n)], {
      id: u64(8n),
      to: addr(randomAccount()),
      amount: i128(300n),
      reference: ref(0x22),
      release_at: u64(2_000_000_000n),
    });
    await apply(queued);
    const cancelled = omnibusEvent("payout_cancelled", [u64(1n)], { id: u64(8n), amount: i128(300n) });
    await apply(cancelled);

    const row = await pool.query(
      "select state, tx_hash, queue_tx_hash, cancel_tx_hash from payout_requests where idempotency_key = 'k2'",
    );
    expect(row.rows[0]).toEqual({
      state: "cancelled",
      tx_hash: queued.txHash,
      queue_tx_hash: queued.txHash,
      cancel_tx_hash: cancelled.txHash,
    });
  });

  it("rejects an unbalanced journal entry at commit", async () => {
    await expect(
      withTransaction(pool, async (client) => {
        await client.query(
          `insert into chain_events (id, ledger, closed_at, tx_hash, contract_id, kind, body)
           values ('x', 1, now(), 'h', 'c', 'deposit', '{}')`,
        );
        const entry = await client.query<{ id: string }>(
          "insert into journal_entries (chain_event_id, kind, token, description) values ('x', 'deposit', 't', 'd') returning id",
        );
        await client.query("insert into postings (entry_id, account, token, amount) values ($1, 'onchain', 't', 5)", [
          entry.rows[0]!.id,
        ]);
      }),
    ).rejects.toThrow(/does not balance/);
  });

  it("skips sub ids that already received funds when registering customers", async () => {
    const customers = new Customers(pool, omnibus);
    await apply(deposit(1n, 10n));
    await apply(deposit(2n, 10n));
    const first = await customers.create({ label: "Ada" });
    expect(first.subId).toBe("3");
    expect(first.depositAddress.startsWith("W")).toBe(true);

    const unregistered = await customers.unregistered();
    expect(unregistered.map((u) => u.subId)).toEqual(["1", "2"]);
  });
});
