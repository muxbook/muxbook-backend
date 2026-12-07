import type { Pool } from "./db/pool.js";
import type { IndexerStatus } from "./indexer/indexer.js";
import { tokenTotals } from "./ledger/queries.js";
import type { Reconciliation } from "./services/reconciler.js";
import { MAX_ATTEMPTS } from "./webhooks/dispatcher.js";

export interface Snapshot {
  indexer: IndexerStatus;
  payoutsByState: Record<string, number>;
  webhooks: { pending: number; failed: number };
  tokens: { token: string; onchain: string; subAccounts: string; suspense: string; pending: string; reconciliation: Reconciliation | null }[];
}

const escapeLabel = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/**
 * Renders a snapshot in the Prometheus text format. Token amounts are in base
 * units; floats lose precision above 2^53, which is fine for graphs and
 * alerts (exact figures come from the API).
 */
export function renderMetrics(s: Snapshot): string {
  const lines: string[] = [];
  const metric = (name: string, help: string, type: "gauge", samples: [Record<string, string>, number | null][]) => {
    const present = samples.filter(([, v]) => v !== null);
    if (present.length === 0) return;
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    for (const [labels, value] of present) {
      const text = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",");
      lines.push(`${name}${text ? `{${text}}` : ""} ${value}`);
    }
  };

  metric("muxbook_indexer_last_ledger", "Last ledger the indexer has applied.", "gauge", [[{}, s.indexer.lastLedger]]);
  metric("muxbook_indexer_lag_ledgers", "Ledgers between the network tip and the indexer.", "gauge", [[{}, s.indexer.lagLedgers]]);
  metric("muxbook_indexer_healthy", "1 if the last indexer run succeeded.", "gauge", [[{}, s.indexer.lastError === null ? 1 : 0]]);
  metric(
    "muxbook_payouts",
    "Payout requests by state.",
    "gauge",
    Object.entries(s.payoutsByState).map(([state, n]) => [{ state }, n]),
  );
  metric("muxbook_webhooks_pending", "Webhook notifications still being retried.", "gauge", [[{}, s.webhooks.pending]]);
  metric(
    "muxbook_webhooks_failed",
    `Webhook notifications that used all ${MAX_ATTEMPTS} attempts.`,
    "gauge",
    [[{}, s.webhooks.failed]],
  );
  const perToken = (pick: (t: Snapshot["tokens"][number]) => number | null) =>
    s.tokens.map((t): [Record<string, string>, number | null] => [{ token: t.token }, pick(t)]);
  metric("muxbook_ledger_onchain_amount", "What the ledger says the account holds.", "gauge", perToken((t) => Number(t.onchain)));
  metric("muxbook_ledger_customer_amount", "Owed to customer sub-accounts.", "gauge", perToken((t) => Number(t.subAccounts)));
  metric("muxbook_ledger_suspense_amount", "Deposits not yet assigned to a customer.", "gauge", perToken((t) => Number(t.suspense)));
  metric("muxbook_ledger_pending_amount", "Queued payouts not yet sent.", "gauge", perToken((t) => Number(t.pending)));
  metric(
    "muxbook_reconciliation_matched",
    "1 if the latest reconciliation matched, 0 if it found a mismatch or failed, absent if never run or still catching up.",
    "gauge",
    perToken((t) => {
      const status = t.reconciliation?.status;
      if (!status || status === "indexer_behind") return null;
      return status === "matched" ? 1 : 0;
    }),
  );
  return lines.join("\n") + "\n";
}

/** Reads what the metrics need from the database. */
export async function collectSnapshot(
  pool: Pool,
  indexer: IndexerStatus,
  tokens: string[],
  latest: Reconciliation[],
): Promise<Snapshot> {
  const [states, hooks, totals] = await Promise.all([
    pool.query<{ state: string; n: string }>("select state, count(*) as n from payout_requests group by state"),
    pool.query<{ pending: string; failed: string }>(
      `select count(*) filter (where delivered_at is null and attempts < $1) as pending,
              count(*) filter (where delivered_at is null and attempts >= $1) as failed
         from webhook_deliveries`,
      [MAX_ATTEMPTS],
    ),
    tokenTotals(pool, tokens),
  ]);
  return {
    indexer,
    payoutsByState: Object.fromEntries(states.rows.map((r) => [r.state, Number(r.n)])),
    webhooks: { pending: Number(hooks.rows[0]!.pending), failed: Number(hooks.rows[0]!.failed) },
    tokens: totals.map((t) => ({ ...t, reconciliation: latest.find((r) => r.token === t.token) ?? null })),
  };
}
