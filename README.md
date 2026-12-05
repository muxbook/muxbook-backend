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

### Reconciliation

Every `RECONCILE_EVERY_MS` (and on `POST /v1/reconciliations/run`) the reconciler indexes to the latest ledger, reads `balance(C…)` by simulation, and compares only if the simulation ran at the ledger the index reached; otherwise it retries. Results: `matched`, `mismatch` (also sent as a webhook), `indexer_behind`, or `error`. It also reports overdrawn sub-accounts.

## API

All `/v1` routes need `Authorization: Bearer <API_KEY>`. Amounts are strings in the token's base units (XLM has 7 decimals). Errors are `{ "error": { "code", "message" } }`.

| Method | Path | |
|---|---|---|
| GET | `/health` | Liveness and indexer status (no auth) |
| GET | `/v1/overview` | Ledger totals per token, latest reconciliation, indexer status |
| GET | `/v1/tokens` | Watched tokens with symbol and decimals |
| GET | `/v1/config` | On-chain signers, thresholds, pause state, policies, daily spend |
| POST | `/v1/customers` | Register a customer `{ label?, externalRef? }`; returns the `W…` deposit address |
| GET | `/v1/customers?limit&offset&q` | Customers with balances |
| GET | `/v1/customers/:subId` | Balance, in-flight and available amounts per token |
| GET | `/v1/customers/:subId/entries` | Journal lines for the customer |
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
| GET | `/v1/reconciliations?token` | Reconciliation history |
| POST | `/v1/reconciliations/run` | Reconcile now |

Repeating a `POST /v1/payouts` or `/v1/book-transfers` with the same idempotency key returns the original request; reusing the key with different parameters returns `409`.

## Webhooks

Set `WEBHOOK_URL` and `WEBHOOK_SECRET`. Each delivery is a `POST` with body `{ id, type, createdAt, data }` and header:

```
Muxbook-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>
```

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

Keys: `FEE_PAYER_SECRET` pays fees and holds no customer funds. `OPERATOR_SECRETS` can move funds within the on-chain limits. Keep `ADMIN_SECRETS` off the API host.

### Send a test deposit (testnet)

```bash
npm run demo:deposit -- <W…|C…> 25
```

Funds a fresh account with friendbot and sends XLM to the address with a plain SAC `transfer`, as a wallet would.

## Tests

```bash
npm test                                                     # unit tests
TEST_DATABASE_URL=postgres://… npm test                      # plus ledger tests on a real Postgres (the database is wiped)
```

The ledger tests apply real event sequences (deposits, immediate and queued payouts, cancellation, book transfers, clawbacks) and check balances, idempotency, request settlement, webhook outbox rows, and the balanced-entry trigger.

## License

[Apache-2.0](LICENSE)
