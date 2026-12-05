import { describe, expect, it } from "vitest";

import { entryFor } from "../src/ledger/postings.js";
import type { ChainEvent } from "../src/stellar/events.js";

const token = "CTOKEN";
const sum = (event: ChainEvent, wasQueued = false) =>
  entryFor(event, wasQueued)!.postings.reduce((acc, p) => acc + p.amount, 0n);

describe("entryFor", () => {
  const events: ChainEvent[] = [
    { kind: "deposit", token, from: null, amount: 10n, subId: 4n, muxed: true },
    { kind: "payout_sent", token, subId: 4n, payoutId: 1n, to: "G", toMuxedId: null, amount: 3n, reference: "" },
    { kind: "payout_queued", token, subId: 4n, payoutId: 2n, to: "G", toMuxedId: null, amount: 3n, reference: "", releaseAt: 0n },
    { kind: "payout_cancelled", token, subId: 4n, payoutId: 2n, amount: 3n },
    { kind: "book_transfer", token, fromSub: 4n, toSub: 5n, amount: 2n, reference: "" },
    { kind: "clawback", token, amount: 1n },
  ];

  it("produces balanced entries for every value-moving event", () => {
    for (const event of events) expect(sum(event)).toBe(0n);
    expect(sum(events[1]!, true)).toBe(0n);
  });

  it("credits the sub-account on a deposit", () => {
    expect(entryFor(events[0]!)!.postings).toEqual([
      { account: "onchain", amount: 10n },
      { account: "sub:4", amount: -10n },
    ]);
  });

  it("books a deposit without a muxed id to sub-account 0", () => {
    const entry = entryFor({ kind: "deposit", token, from: null, amount: 6n, subId: 0n, muxed: false })!;
    expect(entry.postings[1]).toEqual({ account: "sub:0", amount: -6n });
  });

  it("takes an immediate payout from the sub-account, a queued one from pending", () => {
    expect(entryFor(events[1]!)!.postings[0]).toEqual({ account: "sub:4", amount: 3n });
    expect(entryFor(events[1]!, true)!.postings[0]).toEqual({ account: "pending", amount: 3n });
  });

  it("returns config events as no entry", () => {
    expect(entryFor({ kind: "config", name: "paused", details: {} })).toBeNull();
  });

  it("rejects non-positive amounts", () => {
    expect(() => entryFor({ kind: "clawback", token, amount: 0n })).toThrow();
  });
});
