import type { Pool } from "../db/pool.js";

export interface EntryLine {
  entryId: string;
  kind: string;
  token: string;
  description: string;
  /** Signed change to the account's balance, as the account reads it. */
  change: string;
  eventId: string;
  txHash: string;
  ledger: number;
  closedAt: string;
}

export interface TokenTotals {
  token: string;
  /** What the ledger says the omnibus account holds on chain. */
  onchain: string;
  /** Owed to registered and unregistered sub-accounts, excluding suspense. */
  subAccounts: string;
  /** Unattributed deposits (sub-account 0). */
  suspense: string;
  /** Queued payouts not yet sent. */
  pending: string;
  /** Issuer clawbacks still to be attributed to a sub-account. */
  clawback: string;
}

/**
 * Journal lines that touched `account`, newest first. For sub-accounts and
 * `pending` (credit balances) a credit shows as a positive change.
 */
export async function entriesFor(
  pool: Pool,
  account: string,
  limit: number,
  beforeEntryId?: string,
): Promise<EntryLine[]> {
  const creditAccount = account !== "onchain" && account !== "clawback";
  const params: unknown[] = [account, limit];
  if (beforeEntryId) params.push(beforeEntryId);
  const rows = await pool.query<{
    entry_id: string;
    kind: string;
    token: string;
    description: string;
    amount: string;
    event_id: string;
    tx_hash: string;
    ledger: number;
    closed_at: Date;
  }>(
    `select e.id as entry_id, e.kind, e.token, e.description, p.amount,
            c.id as event_id, c.tx_hash, c.ledger, c.closed_at
       from postings p
       join journal_entries e on e.id = p.entry_id
       join chain_events c on c.id = e.chain_event_id
      where p.account = $1 ${beforeEntryId ? "and e.id < $3" : ""}
      order by e.id desc
      limit $2`,
    params,
  );
  return rows.rows.map((r) => ({
    entryId: r.entry_id,
    kind: r.kind,
    token: r.token,
    description: r.description,
    change: (creditAccount ? -BigInt(r.amount) : BigInt(r.amount)).toString(),
    eventId: r.event_id,
    txHash: r.tx_hash,
    ledger: r.ledger,
    closedAt: r.closed_at.toISOString(),
  }));
}

/** Account totals per token, for the overview. */
export async function tokenTotals(pool: Pool, tokens: string[]): Promise<TokenTotals[]> {
  const rows = await pool.query<{ token: string; bucket: string; total: string }>(
    `select token,
            case
              when account = 'sub:0' then 'suspense'
              when account like 'sub:%' then 'subAccounts'
              else account
            end as bucket,
            sum(amount)::text as total
       from postings
      where token = any($1)
      group by 1, 2`,
    [tokens],
  );
  return tokens.map((token) => {
    const get = (bucket: string) => BigInt(rows.rows.find((r) => r.token === token && r.bucket === bucket)?.total ?? "0");
    return {
      token,
      onchain: get("onchain").toString(),
      subAccounts: (-get("subAccounts")).toString(),
      suspense: (-get("suspense")).toString(),
      pending: (-get("pending")).toString(),
      clawback: get("clawback").toString(),
    };
  });
}

export interface ChainEventRow {
  id: string;
  ledger: number;
  closedAt: string;
  txHash: string;
  contractId: string;
  kind: string;
  body: Record<string, unknown>;
}

export async function listEvents(
  pool: Pool,
  filter: { kind?: string; limit: number; beforeId?: string; suspenseOnly?: boolean },
): Promise<ChainEventRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.kind) {
    params.push(filter.kind);
    where.push(`kind = $${params.length}`);
  }
  if (filter.beforeId) {
    params.push(filter.beforeId);
    where.push(`id < $${params.length}`);
  }
  if (filter.suspenseOnly) where.push(`kind = 'deposit' and body->>'subId' = '0'`);
  params.push(filter.limit);
  const rows = await pool.query<{
    id: string;
    ledger: number;
    closed_at: Date;
    tx_hash: string;
    contract_id: string;
    kind: string;
    body: Record<string, unknown>;
  }>(
    `select * from chain_events ${where.length ? `where ${where.join(" and ")}` : ""}
      order by id desc limit $${params.length}`,
    params,
  );
  return rows.rows.map((r) => ({
    id: r.id,
    ledger: r.ledger,
    closedAt: r.closed_at.toISOString(),
    txHash: r.tx_hash,
    contractId: r.contract_id,
    kind: r.kind,
    body: r.body,
  }));
}
