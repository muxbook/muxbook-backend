import { xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { decodeEvent } from "../src/stellar/events.js";
import { addr, i128, randomAccount, randomContract, rawEvent, ref, struct, sym, u64 } from "./helpers.js";

const omnibus = randomContract();
const token = randomContract();
const tokens = new Set([token]);
const asset = xdr.ScVal.scvString("native");

describe("token events", () => {
  it("books a transfer to a W address to its sub-account", () => {
    const from = randomAccount();
    const raw = rawEvent(
      token,
      [sym("transfer"), addr(from), addr(omnibus), asset],
      struct({ amount: i128(250n), to_muxed_id: u64(17n) }),
    );
    expect(decodeEvent(raw, omnibus, tokens)).toEqual({
      kind: "deposit",
      token,
      from,
      amount: 250n,
      subId: 17n,
      muxed: true,
    });
  });

  it("books a transfer to the plain C address to suspense", () => {
    const from = randomAccount();
    const raw = rawEvent(token, [sym("transfer"), addr(from), addr(omnibus), asset], i128(99n));
    expect(decodeEvent(raw, omnibus, tokens)).toEqual({
      kind: "deposit",
      token,
      from,
      amount: 99n,
      subId: 0n,
      muxed: false,
    });
  });

  it("books a mint to the account", () => {
    const raw = rawEvent(token, [sym("mint"), addr(omnibus), asset], struct({ amount: i128(5n), to_muxed_id: u64(3n) }));
    expect(decodeEvent(raw, omnibus, tokens)).toMatchObject({ kind: "deposit", from: null, amount: 5n, subId: 3n });
  });

  it("records a clawback from the account", () => {
    const raw = rawEvent(token, [sym("clawback"), addr(omnibus), asset], i128(40n));
    expect(decodeEvent(raw, omnibus, tokens)).toEqual({ kind: "clawback", token, amount: 40n });
  });

  it("ignores transfers that don't credit the account", () => {
    const outgoing = rawEvent(token, [sym("transfer"), addr(omnibus), addr(randomAccount()), asset], i128(1n));
    const unrelated = rawEvent(token, [sym("transfer"), addr(randomAccount()), addr(randomAccount()), asset], i128(1n));
    expect(decodeEvent(outgoing, omnibus, tokens)).toBeNull();
    expect(decodeEvent(unrelated, omnibus, tokens)).toBeNull();
  });

  it("ignores tokens that aren't watched", () => {
    const raw = rawEvent(randomContract(), [sym("transfer"), addr(randomAccount()), addr(omnibus)], i128(1n));
    expect(decodeEvent(raw, omnibus, tokens)).toBeNull();
  });
});

describe("omnibus events", () => {
  it("decodes payout_sent to a muxed destination", () => {
    const to = randomContract();
    const raw = rawEvent(
      omnibus,
      [sym("payout_sent"), addr(token), u64(8n)],
      struct({ id: u64(3n), to: addr(to), to_muxed_id: u64(77n), amount: i128(1000n), reference: ref(0xab) }),
    );
    expect(decodeEvent(raw, omnibus, tokens)).toEqual({
      kind: "payout_sent",
      token,
      subId: 8n,
      payoutId: 3n,
      to,
      toMuxedId: 77n,
      amount: 1000n,
      reference: "ab".repeat(32),
    });
  });

  it("decodes payout_sent without a muxed id (the field is omitted)", () => {
    const to = randomAccount();
    const raw = rawEvent(
      omnibus,
      [sym("payout_sent"), addr(token), u64(8n)],
      struct({ id: u64(4n), to: addr(to), amount: i128(10n), reference: ref(1) }),
    );
    expect(decodeEvent(raw, omnibus, tokens)).toMatchObject({ kind: "payout_sent", to, toMuxedId: null });
  });

  it("decodes payout_queued, payout_cancelled and book_transfer", () => {
    const queued = rawEvent(
      omnibus,
      [sym("payout_queued"), addr(token), u64(2n)],
      struct({
        id: u64(5n),
        to: addr(randomAccount()),
        amount: i128(700n),
        reference: ref(2),
        release_at: u64(1_800_000_000n),
      }),
    );
    expect(decodeEvent(queued, omnibus, tokens)).toMatchObject({
      kind: "payout_queued",
      subId: 2n,
      payoutId: 5n,
      amount: 700n,
      releaseAt: 1_800_000_000n,
    });

    const cancelled = rawEvent(
      omnibus,
      [sym("payout_cancelled"), addr(token), u64(2n)],
      struct({ id: u64(5n), amount: i128(700n) }),
    );
    expect(decodeEvent(cancelled, omnibus, tokens)).toEqual({
      kind: "payout_cancelled",
      token,
      subId: 2n,
      payoutId: 5n,
      amount: 700n,
    });

    const book = rawEvent(
      omnibus,
      [sym("book_transfer"), addr(token)],
      struct({ from_sub: u64(0n), to_sub: u64(9n), amount: i128(12n), reference: ref(3) }),
    );
    expect(decodeEvent(book, omnibus, tokens)).toEqual({
      kind: "book_transfer",
      token,
      fromSub: 0n,
      toSub: 9n,
      amount: 12n,
      reference: "03".repeat(32),
    });
  });

  it("decodes configuration events", () => {
    const raw = rawEvent(omnibus, [sym("thresholds_changed")], struct({ admin: xdr.ScVal.scvU32(2), operator: xdr.ScVal.scvU32(1) }));
    expect(decodeEvent(raw, omnibus, tokens)).toEqual({
      kind: "config",
      name: "thresholds_changed",
      details: { topics: [], admin: 2, operator: 1 },
    });
  });
});
