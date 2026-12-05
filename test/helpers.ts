import { randomBytes } from "node:crypto";

import { Address, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";

import type { RawEvent } from "../src/stellar/events.js";

export const randomContract = () => StrKey.encodeContract(randomBytes(32));
export const randomAccount = () => StrKey.encodeEd25519PublicKey(randomBytes(32));

export const sym = (s: string) => xdr.ScVal.scvSymbol(s);
export const addr = (a: string) => Address.fromString(a).toScVal();
export const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
export const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });

/** A map ScVal with symbol keys, entries sorted by key as the host requires. */
export function struct(fields: Record<string, xdr.ScVal>): xdr.ScVal {
  const keys = Object.keys(fields).sort();
  return xdr.ScVal.scvMap(keys.map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })));
}

let counter = 0;

/** A RawEvent with an RPC-style id that sorts after every earlier one. */
export function rawEvent(contractId: string, topics: xdr.ScVal[], value: xdr.ScVal, ledger = 1000): RawEvent {
  counter += 1;
  return {
    id: `${String(ledger).padStart(19, "0")}-${String(counter).padStart(10, "0")}`,
    ledger,
    ledgerClosedAt: new Date().toISOString(),
    txHash: randomBytes(32).toString("hex"),
    contractId,
    topics,
    value,
  };
}

export const ref = (byte: number) => xdr.ScVal.scvBytes(Buffer.alloc(32, byte));
