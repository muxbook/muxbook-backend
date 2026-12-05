import { StrKey, encodeMuxedContractAddress, extractBaseAddress } from "@stellar/stellar-sdk";

export type AddressKind = "account" | "muxed_account" | "contract" | "muxed_contract";

export interface ParsedAddress {
  address: string;
  kind: AddressKind;
  /** The address that holds the balance: a `G…` account or a `C…` contract. */
  base: string;
  /** The 64-bit id of an `M…` or `W…` address, otherwise null. */
  muxedId: bigint | null;
}

/** The `W…` deposit address of sub-account `subId` in the omnibus account. */
export function customerAddress(omnibusContractId: string, subId: bigint): string {
  return encodeMuxedContractAddress(omnibusContractId, subId.toString());
}

/**
 * Parses any address a payout can be sent to (`G…`, `M…`, `C…`, `W…`).
 * Returns null for anything else.
 *
 * `M…` and `W…` strkeys carry a 40-byte payload: the 32-byte key or contract
 * id followed by the 8-byte big-endian id (SEP-23).
 */
export function parseAddress(input: string): ParsedAddress | null {
  const address = input.trim();
  if (StrKey.isValidEd25519PublicKey(address)) {
    return { address, kind: "account", base: address, muxedId: null };
  }
  if (StrKey.isValidContract(address)) {
    return { address, kind: "contract", base: address, muxedId: null };
  }
  if (StrKey.isValidMed25519PublicKey(address)) {
    const payload = StrKey.decodeMed25519PublicKey(address);
    return {
      address,
      kind: "muxed_account",
      base: extractBaseAddress(address),
      muxedId: readU64(payload, 32),
    };
  }
  if (StrKey.isValidMuxedContract(address)) {
    const payload = StrKey.decodeMuxedContract(address);
    return {
      address,
      kind: "muxed_contract",
      base: extractBaseAddress(address),
      muxedId: readU64(payload, 32),
    };
  }
  return null;
}

function readU64(bytes: Uint8Array, offset: number): bigint {
  return Buffer.from(bytes).readBigUInt64BE(offset);
}
