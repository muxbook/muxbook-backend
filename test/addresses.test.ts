import { StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { customerAddress, parseAddress } from "../src/stellar/addresses.js";
import { randomAccount, randomContract } from "./helpers.js";

describe("customerAddress", () => {
  it("encodes a W address that parses back to the omnibus id and sub id", () => {
    const omnibus = randomContract();
    const w = customerAddress(omnibus, 42n);
    expect(w.startsWith("W")).toBe(true);
    expect(StrKey.isValidMuxedContract(w)).toBe(true);

    const parsed = parseAddress(w)!;
    expect(parsed.kind).toBe("muxed_contract");
    expect(parsed.base).toBe(omnibus);
    expect(parsed.muxedId).toBe(42n);
  });

  it("handles the largest u64 id", () => {
    const omnibus = randomContract();
    const max = 0xffffffffffffffffn;
    expect(parseAddress(customerAddress(omnibus, max))!.muxedId).toBe(max);
  });

  it("gives different sub ids different addresses", () => {
    const omnibus = randomContract();
    expect(customerAddress(omnibus, 1n)).not.toBe(customerAddress(omnibus, 2n));
  });
});

describe("parseAddress", () => {
  it("parses G and C addresses", () => {
    const g = randomAccount();
    const c = randomContract();
    expect(parseAddress(g)).toEqual({ address: g, kind: "account", base: g, muxedId: null });
    expect(parseAddress(c)).toEqual({ address: c, kind: "contract", base: c, muxedId: null });
  });

  it("parses an M address", () => {
    const g = randomAccount();
    const raw = Buffer.concat([StrKey.decodeEd25519PublicKey(g), Buffer.from("0000000000000007", "hex")]);
    const m = StrKey.encodeMed25519PublicKey(raw);
    const parsed = parseAddress(m)!;
    expect(parsed.kind).toBe("muxed_account");
    expect(parsed.base).toBe(g);
    expect(parsed.muxedId).toBe(7n);
  });

  it("rejects anything else", () => {
    expect(parseAddress("hello")).toBeNull();
    expect(parseAddress("S" + "A".repeat(55))).toBeNull();
  });
});
