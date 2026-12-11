# muxbook-backend

The service behind a **Muxbook** omnibus account. It turns the account's public event stream into per-customer balances, checks those balances against the chain, and signs payouts.

A Muxbook omnibus account holds every customer's funds in one smart account. Each customer gets their own `W…` deposit address (a [CAP-84](https://github.com/stellar/stellar-protocol/blob/master/core/cap-0084.md) muxed contract address), so no memos are needed. The token can only report the account's total (`balance(W…)` is refused by the host), so sub-account balances have to be rebuilt from events. That is this service's job.

| Repo | What it is |
|---|---|
| [muxbook-contracts](https://github.com/muxbook/muxbook-contracts) | The omnibus smart account |
| **muxbook-backend** (this repo) | Indexer, double-entry ledger, reconciliation, REST API, webhooks, payout signer |
| [muxbook-frontend](https://github.com/muxbook/muxbook-frontend) | Operations console |

## What it does

- **Indexes** the omnibus account's events and the watched tokens' `transfer`, `mint` and `clawback` events that touch it, using Stellar RPC `getEvents`.
- **Keeps a double-entry ledger** in Postgres. Every chain event becomes one balanced journal entry; a deferred constraint trigger refuses any entry that doesn't sum to zero.
- **Reconciles** the ledger's `onchain` account with the token's `balance(C…)`, comparing only when both describe the same ledger.
- **Signs and submits** payouts and book transfers with the operator keys, after checking the customer's balance under a per-sub-account lock.
- **Executes** queued payouts when their timelock passes.
- **Sends webhooks** from a transactional outbox, signed with HMAC-SHA256.
- **Admin CLI** for signer, threshold, policy and pause changes, signed with the admin keys.

## The ledger

Postings are signed: debits positive, credits negative.

| Account | Kind | Meaning |
|---|---|---|
| `onchain` | asset | What the omnibus account holds on chain, per the ledger |
| `sub:<id>` | liability | What the account owes sub-account `<id>` |
| `sub:0` | liability | **Suspense**: deposits to the plain `C…` address, with no sub-account id |
| `pending` | liability | Queued payouts not yet sent |
| `clawback` | asset | Issuer clawbacks still to be attributed |

| Chain event | Debit | Credit |
|---|---|---|
| token `transfer`/`mint` to `W…(C, N)` | `onchain` | `sub:N` |
| token `transfer`/`mint` to `C…` | `onchain` | `sub:0` |
| `payout_sent` (immediate) | `sub:N` | `onchain` |
| `payout_queued` | `sub:N` | `pending` |
| `payout_sent` (after the queue) | `pending` | `onchain` |
| `payout_cancelled` | `pending` | `sub:N` |
| `book_transfer` A → B | `sub:A` | `sub:B` |
| token `clawback` from `C…` | `clawback` | `onchain` |

A step-by-step example with real postings is in [docs/worked-example.md](docs/worked-example.md).

Deposits to a `W…` id that was never handed out are still credited to that sub-account and listed under `GET /v1/sub-accounts/unregistered`. New customers never get an id that has already received funds.

### Payout safety

The contract can't see customer balances, so this service checks them. A payout request:

1. is rejected if the token has no on-chain policy or the amount is above `max_per_payout`;
2. is queued if the amount is above `delay_above` (or `queue: true` is sent), otherwise sent at once;
3. takes a Postgres advisory lock on `(sub-account, token)` and checks that the ledger balance, minus payouts and book transfers still in flight, covers the amount;
4. is recorded as `submitting`, then submitted with the operator signatures;
5. is settled by the indexer when the `payout_sent` or `payout_queued` event arrives, matched by its 32-byte reference (`sha256` of the idempotency key).

If submission fails, the request is `failed` and its funds are released. If the outcome is unknown (the RPC call failed after sending), the funds stay reserved. A request still unsettled 10 minutes later, with the indexer caught up, can no longer land (transactions expire after 2 minutes), so it is marked `failed`.

States: `submitting` → `submitted` → `sent`, or `submitted` → `queued` → `sent` | `cancelled`, or `failed`.

A payout carries its transactions: `txHash` is the latest (the send, or the queue transaction while it waits), `queueTxHash` the one that queued it, and `cancelTxHash` the one that cancelled it.

### Reconciliation

Every `RECONCILE_EVERY_MS` (and on `POST /v1/reconciliations/run`) the reconciler indexes to the latest ledger, reads `balance(C…)` by simulation, and compares only if the simulation ran at the ledger the index reached; otherwise it retries. Results: `matched`, `mismatch` (also sent as a webhook), `indexer_behind`, or `error`. It also reports overdrawn sub-accounts.

## API

The same routes are described in [docs/openapi.yaml](docs/openapi.yaml); a test fails if the two drift apart.

All `/v1` routes need `Authorization: Bearer <API_KEY>`. Amounts are strings in the token's base units (XLM has 7 decimals). Errors are `{ "error": { "code", "message" } }`.

| Method | Path | |
|---|---|---|
| GET | `/health` | Database and indexer status, no auth. `503` when the database is unreachable or the last indexer run failed |
| GET | `/v1/overview` | Ledger totals per token, latest reconciliation, indexer status |
| GET | `/v1/metrics` | Prometheus metrics: indexer lag and health, payouts by state, ledger totals per token, webhook backlog, latest reconciliation result. Prometheus can send the API key with `authorization: { credentials: … }` |
| GET | `/v1/tokens` | Watched tokens with symbol and decimals |
| GET | `/v1/config` | On-chain signers, thresholds, pause state, policies, daily spend |
| POST | `/v1/customers` | Register a customer `{ label?, externalRef? }`; returns the `W…` deposit address |
| GET | `/v1/customers?limit&offset&q` | Customers with balances |
| GET | `/v1/customers/:subId` | Balance, in-flight and available amounts per token |
| GET | `/v1/customers/:subId/entries` | Journal lines for the customer |
| GET | `/v1/customers/:subId/entries.csv` | The customer's whole journal as a CSV download, oldest first |
| GET | `/v1/addresses/:address` | Whose address is this? Decodes `G/M/C/W` and finds the customer |
| GET | `/v1/sub-accounts/unregistered` | Funded sub-accounts with no customer |
| GET | `/v1/suspense` | Suspense balance and the deposits that landed there |
| POST | `/v1/payouts` | `{ subId, token, destination, amount, queue? }` with an `Idempotency-Key` header |
| GET | `/v1/payouts?state&subId` | Payout requests |
| GET | `/v1/payouts/:id` | One request |
| POST | `/v1/payouts/:id/cancel` | Cancel a queued payout |
| POST | `/v1/payouts/:id/execute` | Execute a queued payout after its timelock |
| POST | `/v1/book-transfers` | `{ fromSub, toSub, token, amount }` with an `Idempotency-Key` header. `fromSub: 0` assigns suspense funds |
| GET | `/v1/book-transfers?subId` | Book transfers |
| GET | `/v1/events?kind&before` | Indexed chain events |
| GET | `/v1/webhooks?status` | Webhook deliveries with their attempts and last error. `status` is `delivered`, `pending` or `failed` (all attempts used) |
| POST | `/v1/webhooks/:id/retry` | Give an undelivered notification a fresh set of attempts |
| GET | `/v1/reconciliations?token` | Reconciliation history |
| POST | `/v1/reconciliations/run` | Reconcile now |

Repeating a `POST /v1/payouts` or `/v1/book-transfers` with the same idempotency key returns the original request; reusing the key with different parameters returns `409`.

Scrape settings and alert rules are in [docs/monitoring.md](docs/monitoring.md).

## Webhooks

Set `WEBHOOK_URL` and `WEBHOOK_SECRET`. Each delivery is a `POST` with body `{ id, type, createdAt, data }` and header:

```
Muxbook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
```

Receivers should verify every request. [`src/webhooks/verify.ts`](src/webhooks/verify.ts) is a dependency-free `verifySignature(secret, rawBody, header)` that checks the HMAC in constant time and rejects timestamps more than five minutes away. Give it the raw body, not re-serialized JSON. To try it locally, run `WEBHOOK_SECRET=<secret> npm run demo:webhook` and set `WEBHOOK_URL=http://localhost:9000/`.

Types: `deposit.received`, `payout.sent`, `payout.queued`, `payout.cancelled`, `payout.failed`, `book_transfer.recorded`, `clawback.detected`, `config.changed`, `reconciliation.mismatch`. Failed deliveries are retried with exponential backoff (10 s doubling, capped at 1 h) up to 12 attempts. Notifications are written in the same transaction as the ledger change they describe.

## Admin CLI

Signed with `ADMIN_SECRETS` (enough to meet the admin threshold); `pause` is signed with `OPERATOR_SECRETS`. Amounts are in whole tokens.

```bash
npm run admin -- info
npm run admin -- set-policy <token> --max 1000 --daily 5000 --delay-above 250 --delay-seconds 300
npm run admin -- remove-policy <token>
npm run admin -- pause
npm run admin -- unpause
npm run admin -- add-signer <G…|hex> <admin|operator>
npm run admin -- remove-signer <G…|hex>
npm run admin -- set-thresholds <admin> <operator>
npm run admin -- upgrade <wasm-hash>       # after `stellar contract upload`; needs the admin threshold
```

## Run it

Requires Node 22+ and Postgres 14+.

```bash
npm install
cp .env.example .env      # fill in keys, API_KEY and DATABASE_URL
npm run migrate
npm run dev               # API on :4000, plus indexer, reconciler, payout and webhook workers
```

`npm run build && npm start` runs the compiled service; migrations also run at startup.

### With Docker

```bash
cp .env.example .env      # fill in keys and API_KEY; DATABASE_URL is set by compose
docker compose up -d      # Postgres + backend; API on 127.0.0.1:4000 (MUXBOOK_PORT to change)
```

The image runs as the `node` user and reports unhealthy when `/health` returns `503`. To run the image on its own, pass the variables from `.env.example` with `--env-file` and point `DATABASE_URL` at your Postgres.

On `SIGTERM` or `SIGINT` the service stops accepting requests, lets the indexer, reconciler, payout and webhook workers finish what they are doing, then closes the database. It gives up after 20 seconds, so give your supervisor a longer stop timeout (compose sets 30 seconds).

Keys: `FEE_PAYER_SECRET` pays fees and holds no customer funds. `OPERATOR_SECRETS` can move funds within the on-chain limits. Keep `ADMIN_SECRETS` off the API host.

### Send a test deposit (testnet)

```bash
npm run demo:deposit -- <W…|C…> 25
```

Funds a fresh account with friendbot and sends XLM to the address with a plain SAC `transfer`, as a wallet would.

## Testnet run

A full run against the omnibus account [`CBDG2VD2…X6X6`](https://stellar.expert/explorer/testnet/contract/CBDG2VD2A6KRCA5Z3VNBTPV5YBDUXR4MAQJ5LYSABBABPHR54NOBX6X6) on 2026-12-05, driven through this API. Every step was booked from chain events alone, and reconciliation matched the token balance after each one.

| Step | Transaction |
|---|---|
| Admin CLI enables XLM: max 1000, daily 5000, queue above 250, 300 s delay (2-of-2 admin signatures) | [`64bb950b…`](https://stellar.expert/explorer/testnet/tx/64bb950b9c49f18f69debe632dd26d4b1269ab6c1890fffac66013af48dff48a) |
| 600 XLM to customer 1's `W…` address, credited to `sub:1` | [`99bd7f59…`](https://stellar.expert/explorer/testnet/tx/99bd7f59df52c7447ddfb8df2983b80261c79f941ed2b6f4355e8bc591e3ed25) |
| 150 XLM to customer 2's `W…` address, credited to `sub:2` | [`1bdb8e3f…`](https://stellar.expert/explorer/testnet/tx/1bdb8e3fc54c981a9820192d753eabab94c76a403e82e9f75de45f32e46b3ea5) |
| 25 XLM to the plain `C…` address, credited to suspense | [`3531b8ee…`](https://stellar.expert/explorer/testnet/tx/3531b8eece4faa86fcbb18ec88e1e5dc40f9e7052d3c192132021aefa5a91779) |
| 50 XLM payout from `sub:1` to a `G…` address, sent at once | [`0d0a38eb…`](https://stellar.expert/explorer/testnet/tx/0d0a38eb57e8a0d2c0984fdde20de30811ee221b8f46bb65c9a915065e9d3dd6) |
| 300 XLM payout from `sub:1` to an `M…` address, queued (above 250) | [`08fdf382…`](https://stellar.expert/explorer/testnet/tx/08fdf38262c3c690f58992d118a1ad3969b581a9290f6032ac6dcef79521f8ae) |
| The worker executes it after the timelock | [`d7dcd14d…`](https://stellar.expert/explorer/testnet/tx/d7dcd14dc2ac4b8558097c9a458b9c9a9f57a12d8c91dd2e2d42f84196d7cd1d) |
| 10 XLM payout from `sub:2`, queued on request | [`08187485…`](https://stellar.expert/explorer/testnet/tx/08187485b34596bb0eb8b0f9a0c8e0eb207053c48eacf8f8e5b75af7e14bb646) |
| …and cancelled; the funds return to `sub:2` | [`8dd0ad8b…`](https://stellar.expert/explorer/testnet/tx/8dd0ad8bb8f7d3db35c13123e707b6fc47348765e6af43e8fde940ab76cbc6b1) |
| Book transfer of the 25 XLM from suspense to `sub:2` | [`e5258c7f…`](https://stellar.expert/explorer/testnet/tx/e5258c7feb0619ceae292dfe2454dbcbccf9aaa9f0d71874910251f699ff6120) |

| 5 XLM payout from `sub:2`, sent from the [operations console](https://github.com/muxbook/muxbook-frontend) | [`f3e9acb8…`](https://stellar.expert/explorer/testnet/tx/f3e9acb8e9dfeb392fca8d1112c7e62ca592586ff8d8aba87f5e84e5903d0155) |

End state: the account holds 420 XLM; `sub:1` 250, `sub:2` 170, suspense 0. A 200 XLM payout request from `sub:2` (then holding 150) was refused with `insufficient_balance` before reaching the chain. All ten webhooks arrived with valid signatures.

## Tests

```bash
npm test                                                     # unit and API tests
TEST_DATABASE_URL=postgres://… npm test                      # plus ledger tests on a real Postgres (the database is wiped)
```

Wrong API keys are throttled per client address: ten failures in 15 minutes earn a `429` with `retry-after` for the rest of the window, and a correct key resets the count. The counter is in memory, so it resets on restart; keep the API on a private network regardless.

The ledger tests apply real event sequences (deposits, immediate and queued payouts, cancellation, book transfers, clawbacks) and check balances, idempotency, request settlement, webhook outbox rows, and the balanced-entry trigger. The API tests exercise authentication, validation, error codes and the health check over HTTP.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): setup, the rules the ledger must keep, migrations, and how tests are organised.

## License

[Apache-2.0](LICENSE)
