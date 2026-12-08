import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { ChainError, CONTRACT_ERRORS, contractErrorName } from "../src/stellar/contractErrors.js";

describe("contract errors", () => {
  it("names a contract error found in a simulation message", () => {
    expect(contractErrorName("HostError: Error(Contract, #25)\nEvent log...")).toBe("DailyLimitExceeded");
  });

  it("keeps the number for codes it does not know, and ignores other errors", () => {
    expect(contractErrorName("Error(Contract, #999)")).toBe("ContractError999");
    expect(contractErrorName("Error(WasmVm, InvalidAction)")).toBeNull();
  });

  it("puts the name first and keeps only the first line of the message", () => {
    const error = new ChainError("Error(Contract, #20)\nlong diagnostic\nmore");
    expect(error.code).toBe("Paused");
    expect(error.message).toBe("Paused: Error(Contract, #20)");
  });

  it("matches the contract's own error enum when the contracts repo is alongside", () => {
    let source: string;
    try {
      source = readFileSync(new URL("../../muxbook-contracts/contracts/omnibus/src/errors.rs", import.meta.url), "utf8");
    } catch {
      return; // not checked out next to this repo, e.g. in CI
    }
    const fromRust = [...source.matchAll(/^\s*(\w+)\s*=\s*(\d+),/gm)].map((m) => [Number(m[2]), m[1]] as const);
    expect(fromRust.length).toBeGreaterThan(10);
    expect(Object.fromEntries(fromRust)).toEqual(CONTRACT_ERRORS);
  });
});
