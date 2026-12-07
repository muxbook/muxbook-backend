# Monitoring

The backend exposes two things to watch: `GET /health` (no key; `503` when the database is unreachable or the last indexer run failed) and `GET /v1/metrics` (Prometheus text format, needs the API key).

## Scrape configuration

```yaml
scrape_configs:
  - job_name: muxbook
    metrics_path: /v1/metrics
    authorization:
      credentials_file: /etc/prometheus/muxbook-api-key   # the API_KEY value
    static_configs:
      - targets: ["muxbook-backend:4000"]
```

## Metrics

| Metric | Meaning |
|---|---|
| `muxbook_indexer_last_ledger`, `muxbook_indexer_lag_ledgers` | How far the indexer has read, and how far behind the network tip it is |
| `muxbook_indexer_healthy` | `1` when the last indexer run succeeded |
| `muxbook_payouts{state}` | Payout requests by state |
| `muxbook_webhooks_pending`, `muxbook_webhooks_failed` | Notifications still retrying, and ones that used every attempt |
| `muxbook_ledger_onchain_amount{token}` | What the ledger says the account holds, in base units |
| `muxbook_ledger_customer_amount{token}`, `…_suspense_amount`, `…_pending_amount` | Owed to customers, unassigned deposits, queued payouts |
| `muxbook_reconciliation_matched{token}` | `1` if the latest reconciliation matched, `0` for a mismatch or an error; absent while catching up |

## Alerts worth having

```yaml
groups:
  - name: muxbook
    rules:
      - alert: MuxbookReconciliationMismatch
        expr: muxbook_reconciliation_matched == 0
        for: 5m
        labels: { severity: page }
        annotations:
          summary: "Ledger and chain disagree for {{ $labels.token }}"
          description: "Open Reconciliation in the console. Stop payouts (pause the account) until the difference is explained."

      - alert: MuxbookIndexerStalled
        expr: muxbook_indexer_healthy == 0 or muxbook_indexer_lag_ledgers > 50
        for: 10m
        labels: { severity: page }
        annotations:
          summary: "Indexer is behind or failing"
          description: "Balances and payout checks use indexed data, so they are stale until it recovers."

      - alert: MuxbookWebhooksFailing
        expr: muxbook_webhooks_failed > 0
        for: 15m
        labels: { severity: ticket }
        annotations:
          summary: "Webhook notifications gave up"
          description: "Fix the receiver, then use Webhooks in the console (or POST /v1/webhooks/:id/retry)."

      - alert: MuxbookSuspenseNotEmpty
        expr: muxbook_ledger_suspense_amount > 0
        for: 24h
        labels: { severity: ticket }
        annotations:
          summary: "Deposits have waited a day in suspense for {{ $labels.token }}"
          description: "Assign them to a customer or refund them."

      - alert: MuxbookPayoutsStuck
        expr: muxbook_payouts{state=~"submitting|submitted"} > 0
        for: 30m
        labels: { severity: ticket }
        annotations:
          summary: "Payout requests are not settling"
          description: "A submitted payout normally settles within a minute of the indexer reaching it."
```

A mismatch is the one to wake someone for: it means the books no longer match the chain. The reconciler compares only when the simulation ran at the ledger the indexer reached, so a transient lag shows up as "catching up" (the metric is absent), not as `0`.
