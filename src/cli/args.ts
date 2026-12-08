import { xdr } from "@stellar/stellar-sdk";

/** A Wasm hash as 32 bytes. Accepts 64 hex characters, optionally prefixed with 0x. */
export function wasmHashArg(input: string): xdr.ScVal {
  const hex = input.trim().replace(/^0x/i, "");
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error("the Wasm hash must be 64 hex characters, as printed by `stellar contract upload`");
  }
  return xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
}
