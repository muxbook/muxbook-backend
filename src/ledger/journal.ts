import type { Client, Pool } from "../db/pool.js";
import type { ChainEvent, RawEvent } from "../stellar/events.js";
import { jsonSafe } from "../stellar/events.js";
import { enqueueWebhook, type WebhookEventType } from "../webhooks/outbox.js";
import { entryFor, subAccount } from "./postings.js";

export interface ApplyOptions {
  /** Write webhook notifications to the outbox. */
  webhooks: boolean;
}

/**
 * Records one chain event: the raw event, its journal entry, and any payout
 * or book-transfer request it settles. Must run inside a transaction.
 *
 * Applying the same event twice does nothing the second time (the RPC event
 * id is the primary key), so the indexer can safely re-read a range.
 *
 * Returns false when the event had already been applied.
 */
export async function applyEvent(
  client: Client,
  raw: RawEvent,
  event: ChainEvent,
  options: ApplyOptions,
): Promise<boolean> {
  const body = jsonSafe(event) as Record<string, unknown>;
  const inserted = await client.query(
    `insert into chain_events (id, ledger, closed_at, tx_hash, contract_id, kind, body)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (id) do nothing`,
    [raw.id, raw.ledger, raw.ledgerClosedAt, raw.txHash, raw.contractId, event.kind, JSON.stringify(body)],
  );
  if (inserted.rowCount === 0) return false;

  // A payout_sent either closes a payout that was queued earlier (the funds
  // are already in `pending`) or is an immediate payout.
  let wasQueued = false;
  if (event.kind === "payout_sent") {
    const queued = await client.query(
      "select 1 from chain_events where kind = 'payout_queued' and body->>'payoutId' = $1",
      [event.payoutId.toString()],
    );
    wasQueued = (queued.rowCount ?? 0) > 0;
  }

  const spec = entryFor(event, wasQueued);
  if (spec) {
    const entry = await client.query<{ id: string }>(
      `insert into journal_entries (chain_event_id, kind, token, description)
       values ($1, $2, $3, $4) returning id`,
      [raw.id, spec.kind, spec.token, spec.description],
    );
    const entryId = entry.rows[0]!.id;
    for (const posting of spec.postings) {
      await client.query("insert into postings (entry_id, account, token, amount) values ($1, $2, $3, $4)", [
        entryId,
        posting.account,
        spec.token,
        posting.amount.toString(),
      ]);
    }
  }

  await settleRequests(client, raw, event);

  if (options.webhooks) {
    const type = webhookTypeFor(event);
    if (type) {
      await enqueueWebhook(client, type, { ...body, eventId: raw.id, ledger: raw.ledger, txHash: raw.txHash });
    }
  }
  return true;
}

/** Moves API requests forward when their on-chain event arrives. */
async function settleRequests(client: Client, raw: RawEvent, event: ChainEvent): Promise<void> {
  switch (event.kind) {
    case "payout_sent":
      await client.query(
        `update payout_requests
            set state = 'sent', chain_payout_id = $2, tx_hash = $3, error = null, updated_at = now()
          where reference = $1`,
        [event.reference, event.payoutId.toString(), raw.txHash],
      );
      break;
    case "payout_queued":
      await client.query(
        `update payout_requests
            set state = 'queued', chain_payout_id = $2, tx_hash = $3, queue_tx_hash = $3,
                release_at = to_timestamp($4), error = null, updated_at = now()
          where reference = $1 and state <> 'sent'`,
        [event.reference, event.payoutId.toString(), raw.txHash, Number(event.releaseAt)],
      );
      break;
    case "payout_cancelled":
      await client.query(
        `update payout_requests
            set state = 'cancelled', cancel_tx_hash = $2, updated_at = now()
          where chain_payout_id = $1`,
        [event.payoutId.toString(), raw.txHash],
      );
      break;
    case "book_transfer":
      await client.query(
        `update book_transfer_requests
            set state = 'recorded', tx_hash = $2, error = null, updated_at = now()
          where reference = $1`,
        [event.reference, raw.txHash],
      );
      break;
    default:
      break;
  }
}

function webhookTypeFor(event: ChainEvent): WebhookEventType | null {
  switch (event.kind) {
    case "deposit":
      return "deposit.received";
    case "payout_sent":
      return "payout.sent";
    case "payout_queued":
      return "payout.queued";
    case "payout_cancelled":
      return "payout.cancelled";
    case "book_transfer":
      return "book_transfer.recorded";
    case "clawback":
      return "clawback.detected";
    case "config":
      return "config.changed";
  }
}

// ---------- balance queries ----------

/**
 * The balance of a ledger account. Asset accounts (`onchain`, `clawback`)
 * carry debit balances; liability accounts (`sub:N`, `pending`) carry credit
 * balances, so their sums are negated to read as positive amounts.
 */
export async function accountBalance(db: Pool | Client, account: string, token: string): Promise<bigint> {
  const result = await db.query<{ total: string }>(
    "select coalesce(sum(amount), 0) as total from postings where account = $1 and token = $2",
    [account, token],
  );
  const total = BigInt(result.rows[0]!.total);
  return isDebitAccount(account) ? total : -total;
}

export function isDebitAccount(account: string): boolean {
  return account === "onchain" || account === "clawback";
}

/** What a sub-account is owed in `token`, per the ledger. */
export function subBalance(db: Pool | Client, subId: bigint, token: string): Promise<bigint> {
  return accountBalance(db, subAccount(subId), token);
}

/**
 * Amounts that have left a sub-account in the API but not yet on the ledger:
 * payouts and book transfers that are being submitted or await indexing.
 */
export async function inFlight(db: Pool | Client, subId: bigint, token: string): Promise<bigint> {
  const result = await db.query<{ total: string }>(
    `select coalesce(sum(amount), 0) as total from (
       select amount from payout_requests
        where sub_id = $1 and token = $2 and state in ('submitting', 'submitted')
       union all
       select amount from book_transfer_requests
        where from_sub = $1 and token = $2 and state in ('submitting', 'submitted')
     ) as moving`,
    [subId.toString(), token],
  );
  return BigInt(result.rows[0]!.total);
}

/** Balance minus in-flight amounts: what can still be paid out or moved. */
export async function availableBalance(db: Pool | Client, subId: bigint, token: string): Promise<bigint> {
  const [balance, moving] = await Promise.all([subBalance(db, subId, token), inFlight(db, subId, token)]);
  return balance - moving;
}

/** Serializes balance checks for one sub-account and token until commit. */
export async function lockSubAccount(client: Client, subId: bigint, token: string): Promise<void> {
  await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`sub:${subId}:${token}`]);
}
