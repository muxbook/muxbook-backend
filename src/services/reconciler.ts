import { withTransaction, type Pool } from "../db/pool.js";
import type { Indexer } from "../indexer/indexer.js";
import { accountBalance } from "../ledger/journal.js";
import { ONCHAIN } from "../ledger/postings.js";
import type { Chain } from "../stellar/chain.js";
import { enqueueWebhook } from "../webhooks/outbox.js";

export interface Reconciliation {
  id: string;
  token: string;
  ledgerBalance: string;
  chainBalance: string | null;
  difference: string | null;
  status: "matched" | "mismatch" | "indexer_behind" | "error";
  indexedLedger: number | null;
  latestLedger: number | null;
  detail: string | null;
  createdAt: string;
}

interface ReconciliationRow {
  id: string;
  token: string;
  ledger_balance: string;
  chain_balance: string | null;
  difference: string | null;
  status: Reconciliation["status"];
  indexed_ledger: number | null;
  latest_ledger: number | null;
  detail: string | null;
  created_at: Date;
}

const ATTEMPTS = 3;

/**
 * Compares the ledger's `onchain` balance with what the token contract says
 * the omnibus account holds.
 *
 * A comparison only means something when both describe the same ledger. The
 * balance read returns the ledger it ran against; the reconciler indexes up
 * to the latest ledger first and accepts the comparison only when the two
 * ledger numbers agree, retrying a few times if a new ledger closes between
 * the steps.
 */
export class Reconciler {
  constructor(
    private readonly pool: Pool,
    private readonly chain: Chain,
    private readonly indexer: Indexer,
    private readonly tokens: string[],
    private readonly webhooks: boolean,
  ) {}

  async runAll(): Promise<Reconciliation[]> {
    const out: Reconciliation[] = [];
    for (const token of this.tokens) out.push(await this.run(token));
    return out;
  }

  async run(token: string): Promise<Reconciliation> {
    let indexed: number | null = null;
    let readAt: number | null = null;
    let chainBalance: bigint | null = null;
    try {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        indexed = await this.indexer.catchUp();
        const read = await this.chain.tokenBalance(token);
        readAt = read.ledger;
        chainBalance = read.balance;
        // A ledger closed between indexing and reading: index again.
        if (readAt === indexed) break;
      }
    } catch (error) {
      return this.record({
        token,
        ledgerBalance: await accountBalance(this.pool, ONCHAIN, token),
        chainBalance: null,
        status: "error",
        indexedLedger: indexed,
        latestLedger: readAt,
        detail: (error as Error).message,
      });
    }

    const ledgerBalance = await accountBalance(this.pool, ONCHAIN, token);
    if (readAt !== indexed || chainBalance === null) {
      return this.record({
        token,
        ledgerBalance,
        chainBalance,
        status: "indexer_behind",
        indexedLedger: indexed,
        latestLedger: readAt,
        detail: `balance read at ledger ${readAt}, ledger indexed to ${indexed}`,
      });
    }

    const negative = await this.pool.query<{ n: string }>(
      `select count(*)::text as n from (
         select account from postings where token = $1 and account like 'sub:%'
          group by account having sum(amount) > 0
       ) as overdrawn`,
      [token],
    );
    const overdrawn = Number(negative.rows[0]!.n);
    const matched = chainBalance === ledgerBalance;
    const notes: string[] = [];
    if (!matched) notes.push(`chain holds ${chainBalance - ledgerBalance} more than the ledger records`);
    if (overdrawn > 0) notes.push(`${overdrawn} sub-account(s) are overdrawn`);

    return this.record({
      token,
      ledgerBalance,
      chainBalance,
      status: matched ? "matched" : "mismatch",
      indexedLedger: indexed,
      latestLedger: readAt,
      detail: notes.length ? notes.join("; ") : null,
    });
  }

  async latest(): Promise<Reconciliation[]> {
    const rows = await this.pool.query<ReconciliationRow>(
      `select distinct on (token) * from reconciliations order by token, created_at desc`,
    );
    return rows.rows.map(toReconciliation);
  }

  async list(limit: number, token?: string): Promise<Reconciliation[]> {
    const rows = token
      ? await this.pool.query<ReconciliationRow>(
          "select * from reconciliations where token = $2 order by created_at desc limit $1",
          [limit, token],
        )
      : await this.pool.query<ReconciliationRow>("select * from reconciliations order by created_at desc limit $1", [
          limit,
        ]);
    return rows.rows.map(toReconciliation);
  }

  private async record(input: {
    token: string;
    ledgerBalance: bigint;
    chainBalance: bigint | null;
    status: Reconciliation["status"];
    indexedLedger: number | null;
    latestLedger: number | null;
    detail: string | null;
  }): Promise<Reconciliation> {
    return withTransaction(this.pool, async (client) => {
      const difference = input.chainBalance === null ? null : input.chainBalance - input.ledgerBalance;
      const row = await client.query<ReconciliationRow>(
        `insert into reconciliations
           (token, ledger_balance, chain_balance, difference, status, indexed_ledger, latest_ledger, detail)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
        [
          input.token,
          input.ledgerBalance.toString(),
          input.chainBalance?.toString() ?? null,
          difference?.toString() ?? null,
          input.status,
          input.indexedLedger,
          input.latestLedger,
          input.detail,
        ],
      );
      const result = toReconciliation(row.rows[0]!);
      if (this.webhooks && result.status === "mismatch") {
        await enqueueWebhook(client, "reconciliation.mismatch", result);
      }
      return result;
    });
  }
}

function toReconciliation(row: ReconciliationRow): Reconciliation {
  return {
    id: row.id,
    token: row.token,
    ledgerBalance: row.ledger_balance,
    chainBalance: row.chain_balance,
    difference: row.difference,
    status: row.status,
    indexedLedger: row.indexed_ledger,
    latestLedger: row.latest_ledger,
    detail: row.detail,
    createdAt: row.created_at.toISOString(),
  };
}
