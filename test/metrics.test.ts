import { describe, expect, it } from "vitest";

import { renderMetrics, type Snapshot } from "../src/metrics.js";

const snapshot = (over: Partial<Snapshot> = {}): Snapshot => ({
  indexer: { lastLedger: 100, latestLedger: 102, lagLedgers: 2, lastError: null, lastRunAt: null },
  payoutsByState: { sent: 3, queued: 1 },
  webhooks: { pending: 2, failed: 1 },
  tokens: [
    {
      token: "CTOKEN",
      onchain: "4200000000",
      subAccounts: "4200000000",
      suspense: "0",
      pending: "0",
      reconciliation: { status: "matched" } as never,
    },
  ],
  ...over,
});

describe("renderMetrics", () => {
  it("writes HELP, TYPE and samples in the Prometheus text format", () => {
    const text = renderMetrics(snapshot());
    expect(text).toContain("# HELP muxbook_indexer_lag_ledgers");
    expect(text).toContain("# TYPE muxbook_indexer_lag_ledgers gauge");
    expect(text).toContain("muxbook_indexer_lag_ledgers 2\n");
    expect(text).toContain('muxbook_payouts{state="sent"} 3\n');
    expect(text).toContain('muxbook_ledger_onchain_amount{token="CTOKEN"} 4200000000\n');
    expect(text).toContain("muxbook_webhooks_failed 1\n");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("reports indexer health as 1 or 0", () => {
    expect(renderMetrics(snapshot())).toContain("muxbook_indexer_healthy 1\n");
    const broken = snapshot({ indexer: { lastLedger: 1, latestLedger: 1, lagLedgers: 0, lastError: "rpc down", lastRunAt: null } });
    expect(renderMetrics(broken)).toContain("muxbook_indexer_healthy 0\n");
  });

  it("leaves out samples it does not know instead of writing nulls", () => {
    const text = renderMetrics(snapshot({ indexer: { lastLedger: null, latestLedger: null, lagLedgers: null, lastError: null, lastRunAt: null } }));
    expect(text).not.toContain("muxbook_indexer_lag_ledgers");
    expect(text).not.toContain("null");
    expect(text).not.toContain("NaN");
  });

  it("maps reconciliation status: matched 1, mismatch 0, catching up absent", () => {
    const withStatus = (status: string | null) =>
      renderMetrics(snapshot({ tokens: [{ ...snapshot().tokens[0]!, reconciliation: status ? ({ status } as never) : null }] }));
    expect(withStatus("matched")).toContain('muxbook_reconciliation_matched{token="CTOKEN"} 1');
    expect(withStatus("mismatch")).toContain('muxbook_reconciliation_matched{token="CTOKEN"} 0');
    expect(withStatus("error")).toContain('muxbook_reconciliation_matched{token="CTOKEN"} 0');
    expect(withStatus("indexer_behind")).not.toContain("muxbook_reconciliation_matched");
    expect(withStatus(null)).not.toContain("muxbook_reconciliation_matched");
  });

  it("escapes label values", () => {
    const text = renderMetrics(snapshot({ payoutsByState: { 'we"ird\\': 1 } }));
    expect(text).toContain('muxbook_payouts{state="we\\"ird\\\\"} 1');
  });
});
