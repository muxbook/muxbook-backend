import type { ChainEvent } from "../stellar/events.js";

/** Ledger accounts. Postings are signed: debit positive, credit negative. */
export const ONCHAIN = "onchain";
export const PENDING = "pending";
export const CLAWBACK = "clawback";
export const subAccount = (subId: bigint) => `sub:${subId}`;

export interface Posting {
  account: string;
  amount: bigint;
}

export interface EntrySpec {
  kind: string;
  token: string;
  description: string;
  postings: Posting[];
}

/**
 * The journal entry for a chain event, or null for events that don't move
 * value (configuration changes).
 *
 * | Event                          | Debit           | Credit          |
 * |--------------------------------|-----------------|-----------------|
 * | deposit to sub N               | onchain         | sub:N           |
 * | payout_sent (immediate)        | sub:N           | onchain         |
 * | payout_queued                  | sub:N           | pending         |
 * | payout_sent (was queued)       | pending         | onchain         |
 * | payout_cancelled               | pending         | sub:N           |
 * | book_transfer A → B            | sub:A           | sub:B           |
 * | clawback by the issuer         | clawback        | onchain         |
 *
 * `wasQueued` tells whether a `payout_sent` closes a payout that was queued
 * earlier (the caller looks this up from the payout id).
 */
export function entryFor(event: ChainEvent, wasQueued = false): EntrySpec | null {
  switch (event.kind) {
    case "deposit": {
      const target = subAccount(event.subId);
      const description = event.muxed
        ? `Deposit to sub-account ${event.subId}`
        : "Deposit to the plain contract address (suspense, sub-account 0)";
      return pair("deposit", event.token, description, ONCHAIN, target, event.amount);
    }
    case "payout_sent":
      return wasQueued
        ? pair("payout_sent", event.token, `Queued payout ${event.payoutId} sent`, PENDING, ONCHAIN, event.amount)
        : pair(
            "payout_sent",
            event.token,
            `Payout ${event.payoutId} from sub-account ${event.subId}`,
            subAccount(event.subId),
            ONCHAIN,
            event.amount,
          );
    case "payout_queued":
      return pair(
        "payout_queued",
        event.token,
        `Payout ${event.payoutId} from sub-account ${event.subId} queued`,
        subAccount(event.subId),
        PENDING,
        event.amount,
      );
    case "payout_cancelled":
      return pair(
        "payout_cancelled",
        event.token,
        `Queued payout ${event.payoutId} cancelled`,
        PENDING,
        subAccount(event.subId),
        event.amount,
      );
    case "book_transfer":
      return pair(
        "book_transfer",
        event.token,
        `Book transfer from sub-account ${event.fromSub} to ${event.toSub}`,
        subAccount(event.fromSub),
        subAccount(event.toSub),
        event.amount,
      );
    case "clawback":
      return pair("clawback", event.token, "Issuer clawback from the omnibus account", CLAWBACK, ONCHAIN, event.amount);
    case "config":
      return null;
  }
}

function pair(kind: string, token: string, description: string, debit: string, credit: string, amount: bigint): EntrySpec {
  if (amount <= 0n) throw new Error(`${kind}: amount must be positive, got ${amount}`);
  return {
    kind,
    token,
    description,
    postings: [
      { account: debit, amount },
      { account: credit, amount: -amount },
    ],
  };
}
