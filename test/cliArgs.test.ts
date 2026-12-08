import { describe, expect, it } from "vitest";

import { wasmHashArg } from "../src/cli/args.js";

import type { xdr } from "@stellar/stellar-sdk";

const hex = (value: xdr.ScVal) => Buffer.from((value as { bytes: { value: Uint8Array } }).bytes.value).toString("hex");
const HASH = "612d1c00c477eefc6567be832078f289452e668983e733a0e6062180d9fd0143";

describe("wasmHashArg", () => {
  it("encodes 64 hex characters as 32 bytes", () => {
    const value = wasmHashArg(HASH);
    expect(value.type).toBe("scvBytes");
    expect(hex(value)).toBe(HASH);
  });
  it("accepts a 0x prefix, surrounding spaces and upper case", () => {
    expect(hex(wasmHashArg(` 0x${HASH.toUpperCase()} `))).toBe(HASH);
  });
  it("rejects anything else", () => {
    for (const bad of ["", "abc", HASH.slice(1), HASH + "00", "z".repeat(64)]) {
      expect(() => wasmHashArg(bad), bad).toThrow("64 hex characters");
    }
  });
});
