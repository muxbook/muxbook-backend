import { scValToNative, xdr } from "@stellar/stellar-sdk";

/**
 * One contract event as returned by Stellar RPC `getEvents`, reduced to the
 * fields the ledger needs.
 */
export interface RawEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  contractId: string;
  topics: xdr.ScVal[];
  value: xdr.ScVal;
}

/**
 * Events that change the books.
 *
 * Deposits and clawbacks come from token contracts. Everything else comes
 * from the omnibus account itself. A deposit to the plain `C…` address (no
 * muxed id) belongs to sub-account 0, the suspense sub-account.
 */
export type ChainEvent =
  | { kind: "deposit"; token: string; from: string | null; amount: bigint; subId: bigint; muxed: boolean }
  | { kind: "clawback"; token: string; amount: bigint }
  | {
      kind: "payout_sent";
      token: string;
      subId: bigint;
      payoutId: bigint;
      to: string;
      toMuxedId: bigint | null;
      amount: bigint;
      reference: string;
    }
  | {
      kind: "payout_queued";
      token: string;
      subId: bigint;
      payoutId: bigint;
      to: string;
      toMuxedId: bigint | null;
      amount: bigint;
      reference: string;
      releaseAt: bigint;
    }
  | { kind: "payout_cancelled"; token: string; subId: bigint; payoutId: bigint; amount: bigint }
  | { kind: "book_transfer"; token: string; fromSub: bigint; toSub: bigint; amount: bigint; reference: string }
  | { kind: "config"; name: string; details: Record<string, unknown> };

const CONFIG_EVENTS = new Set([
  "signer_added",
  "signer_removed",
  "thresholds_changed",
  "policy_set",
  "policy_removed",
  "paused",
  "unpaused",
  "upgraded",
]);

/**
 * Turns a raw event into a `ChainEvent`, or null when it doesn't affect the
 * omnibus account (for example a token transfer between two other parties).
 */
export function decodeEvent(raw: RawEvent, omnibus: string, tokens: ReadonlySet<string>): ChainEvent | null {
  const name = symbolAt(raw.topics, 0);
  if (name === null) return null;

  if (raw.contractId === omnibus) {
    return decodeOmnibusEvent(name, raw);
  }
  if (tokens.has(raw.contractId)) {
    return decodeTokenEvent(name, raw, omnibus);
  }
  return null;
}

function decodeTokenEvent(name: string, raw: RawEvent, omnibus: string): ChainEvent | null {
  const token = raw.contractId;

  // transfer: topics [transfer, from, to, asset?], data i128 | {amount, to_muxed_id}
  if (name === "transfer") {
    const to = addressAt(raw.topics, 2);
    if (to !== omnibus) return null;
    return depositFrom(token, addressAt(raw.topics, 1), raw.value);
  }
  // mint: topics [mint, to, asset?], same data shapes as transfer
  if (name === "mint") {
    const to = addressAt(raw.topics, 1);
    if (to !== omnibus) return null;
    return depositFrom(token, null, raw.value);
  }
  // clawback: topics [clawback, from, asset?], data i128
  if (name === "clawback") {
    const from = addressAt(raw.topics, 1);
    if (from !== omnibus) return null;
    return { kind: "clawback", token, amount: toBigInt(scValToNative(raw.value)) };
  }
  return null;
}

/**
 * CAP-67: with no muxed destination the data is the bare i128 amount; with a
 * muxed destination it is a map `{ amount, to_muxed_id }`. CAP-84 fixes
 * `to_muxed_id` to u64 for muxed contract destinations. Anything else (no id,
 * or a non-numeric id) is booked to the suspense sub-account 0.
 */
function depositFrom(token: string, from: string | null, value: xdr.ScVal): ChainEvent {
  const data = scValToNative(value) as unknown;
  if (typeof data === "bigint" || typeof data === "number") {
    return { kind: "deposit", token, from, amount: toBigInt(data), subId: 0n, muxed: false };
  }
  const map = data as { amount?: unknown; to_muxed_id?: unknown };
  const amount = toBigInt(map.amount);
  const id = map.to_muxed_id;
  if (typeof id === "bigint" || typeof id === "number") {
    return { kind: "deposit", token, from, amount, subId: toBigInt(id), muxed: true };
  }
  return { kind: "deposit", token, from, amount, subId: 0n, muxed: false };
}

function decodeOmnibusEvent(name: string, raw: RawEvent): ChainEvent | null {
  const data = (scValToNative(raw.value) ?? {}) as Record<string, unknown>;

  switch (name) {
    case "payout_sent":
      return {
        kind: "payout_sent",
        token: requireAddress(raw.topics, 1),
        subId: requireU64(raw.topics, 2),
        payoutId: toBigInt(data.id),
        to: String(data.to),
        toMuxedId: optionalBigInt(data.to_muxed_id),
        amount: toBigInt(data.amount),
        reference: toHex(data.reference),
      };
    case "payout_queued":
      return {
        kind: "payout_queued",
        token: requireAddress(raw.topics, 1),
        subId: requireU64(raw.topics, 2),
        payoutId: toBigInt(data.id),
        to: String(data.to),
        toMuxedId: optionalBigInt(data.to_muxed_id),
        amount: toBigInt(data.amount),
        reference: toHex(data.reference),
        releaseAt: toBigInt(data.release_at),
      };
    case "payout_cancelled":
      return {
        kind: "payout_cancelled",
        token: requireAddress(raw.topics, 1),
        subId: requireU64(raw.topics, 2),
        payoutId: toBigInt(data.id),
        amount: toBigInt(data.amount),
      };
    case "book_transfer":
      return {
        kind: "book_transfer",
        token: requireAddress(raw.topics, 1),
        fromSub: toBigInt(data.from_sub),
        toSub: toBigInt(data.to_sub),
        amount: toBigInt(data.amount),
        reference: toHex(data.reference),
      };
    default:
      if (CONFIG_EVENTS.has(name)) {
        const topicValues = raw.topics.slice(1).map((t) => jsonSafe(scValToNative(t)));
        return {
          kind: "config",
          name,
          details: { topics: topicValues, ...(jsonSafe(data) as Record<string, unknown>) },
        };
      }
      return null;
  }
}

// ---------- small decoding helpers ----------

function symbolAt(topics: xdr.ScVal[], index: number): string | null {
  const topic = topics[index];
  if (topic?.type !== "scvSymbol") return null;
  return topic.sym.toString();
}

function addressAt(topics: xdr.ScVal[], index: number): string | null {
  const topic = topics[index];
  if (topic?.type !== "scvAddress") return null;
  return String(scValToNative(topic));
}

function requireAddress(topics: xdr.ScVal[], index: number): string {
  const address = addressAt(topics, index);
  if (address === null) throw new Error(`expected an address at topic ${index}`);
  return address;
}

function requireU64(topics: xdr.ScVal[], index: number): bigint {
  const topic = topics[index];
  if (!topic) throw new Error(`missing topic ${index}`);
  return toBigInt(scValToNative(topic));
}

function toBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`expected an integer, got ${String(value)}`);
}

function optionalBigInt(value: unknown): bigint | null {
  return value === undefined || value === null ? null : toBigInt(value);
}

function toHex(value: unknown): string {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  throw new Error("expected bytes");
}

/** Converts bigints and byte arrays so a value can be stored as JSON. */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
}
