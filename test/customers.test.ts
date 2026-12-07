/** Customer registration and listing against a real Postgres (TEST_DATABASE_URL, wiped). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { migrate } from "../src/db/migrate.js";
import { createPool, withTransaction, type Pool } from "../src/db/pool.js";
import { applyEvent } from "../src/ledger/journal.js";
import { Customers } from "../src/services/customers.js";
import { parseAddress } from "../src/stellar/addresses.js";
import { decodeEvent } from "../src/stellar/events.js";
import { addr, i128, randomAccount, randomContract, rawEvent, struct, sym, u64 } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("customers (postgres)", () => {
  let pool: Pool;
  let customers: Customers;
  const omnibus = randomContract();
  const token = randomContract();

  const deposit = (subId: bigint, amount: bigint) => {
    const raw = rawEvent(
      token,
      [sym("transfer"), addr(randomAccount()), addr(omnibus), sym("native")],
      struct({ amount: i128(amount), to_muxed_id: u64(subId) }),
    );
    return withTransaction(pool, async (client) => {
      await applyEvent(client, raw, decodeEvent(raw, omnibus, new Set([token]))!, { webhooks: false });
    });
  };

  beforeAll(async () => {
    pool = createPool(url!);
    await pool.query("drop schema public cascade; create schema public;");
    await migrate(pool);
    customers = new Customers(pool, omnibus);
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

  it("assigns sequential sub-account ids and derives each W address from them", async () => {
    const first = await customers.create({ label: "Amara" });
    const second = await customers.create({});
    expect([first.subId, second.subId]).toEqual(["1", "2"]);
    expect(first.depositAddress.startsWith("W")).toBe(true);
    expect(parseAddress(first.depositAddress)).toMatchObject({ base: omnibus, muxedId: 1n });
    expect(second.label).toBeNull();
  });

  it("skips ids that received funds before anyone registered them", async () => {
    await deposit(1n, 10n);
    await deposit(2n, 10n);
    const customer = await customers.create({ label: "Late" });
    expect(customer.subId).toBe("3");
  });

  it("rejects a duplicate external reference without using up an id", async () => {
    await customers.create({ externalRef: "user_1" });
    await expect(customers.create({ externalRef: "user_1" })).rejects.toMatchObject({ status: 409, code: "duplicate_external_ref" });
    expect((await customers.create({ externalRef: "user_2" })).subId).toBe("2");
  });

  it("gets, finds and counts", async () => {
    const created = await customers.create({ label: "Lucas" });
    expect(await customers.get(1n)).toEqual(created);
    expect(await customers.find(9n)).toBeNull();
    await expect(customers.get(9n)).rejects.toMatchObject({ status: 404 });
    expect(await customers.count()).toBe(1);
  });

  it("lists newest first with balances, and searches by label, reference and number", async () => {
    await customers.create({ label: "Amara Okafor", externalRef: "user_1001" });
    await customers.create({ label: "Lucas Pereira", externalRef: "user_1002" });
    await deposit(1n, 500n);

    const all = await customers.list(10, 0);
    expect(all.total).toBe(2);
    expect(all.customers.map((c) => c.subId)).toEqual(["2", "1"]);
    expect(all.customers[1]!.balances).toEqual([{ token, balance: "500" }]);
    expect(all.customers[0]!.balances).toEqual([]);

    expect((await customers.list(10, 0, "lucas")).customers.map((c) => c.subId)).toEqual(["2"]);
    expect((await customers.list(10, 0, "USER_1001")).customers.map((c) => c.subId)).toEqual(["1"]);
    expect((await customers.list(10, 0, "2")).customers.map((c) => c.subId)).toEqual(["2"]);
    expect((await customers.list(10, 0, "nobody")).total).toBe(0);
    expect((await customers.list(1, 1)).customers.map((c) => c.subId)).toEqual(["1"]);
  });

  it("finds funded sub-accounts that nobody registered, but not suspense", async () => {
    await customers.create({ label: "Registered" });
    await deposit(1n, 100n);
    await deposit(4242n, 70n);
    const raw = rawEvent(token, [sym("transfer"), addr(randomAccount()), addr(omnibus), sym("native")], i128(5n));
    await withTransaction(pool, async (client) => {
      await applyEvent(client, raw, decodeEvent(raw, omnibus, new Set([token]))!, { webhooks: false });
    });

    const stray = await customers.unregistered();
    expect(stray).toHaveLength(1);
    expect(stray[0]).toMatchObject({ subId: "4242", balances: [{ token, balance: "70" }] });
    expect(parseAddress(stray[0]!.depositAddress)).toMatchObject({ base: omnibus, muxedId: 4242n });
  });
});
