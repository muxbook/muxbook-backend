# Contributing to muxbook-backend

Thanks for helping. This service keeps the books for money held on behalf of customers, so changes are reviewed for correctness of the ledger first and features second.

## Set up

- Node 22 or later
- Postgres 14 or later, with an empty database the tests may wipe

```bash
npm install
npm run typecheck
TEST_DATABASE_URL=postgres://localhost/muxbook_test npm test
```

Without `TEST_DATABASE_URL` the Postgres tests are skipped and only the unit and API tests run. CI runs everything against Postgres 16.

To run the service against testnet, follow "Run it" in the README. `docker compose up` gives you Postgres and the backend together.

## Rules the ledger must keep

- **Balances come from postings only.** Every balance is a sum over `postings`. Don't add a balance column or cache that can drift from them.
- **Every journal entry balances.** The `postings_balanced` trigger rejects, at commit, an entry whose postings don't sum to zero. Write both sides in the same transaction, and keep each entry to one token.
- **Chain events apply once.** `applyEvent` relies on the `chain_events` primary key. Anything that reacts to an event (request settlement, webhooks) goes inside `applyEvent`'s transaction, so it happens exactly once with the ledger change.
- **The chain is the source of truth.** A payout or book transfer changes the ledger only when its event is indexed, never when the API call returns.
- **Amounts are integers in base units.** Use `bigint` in code and strings in JSON and SQL parameters. Never pass an amount through a JavaScript `number`.
- **Lock before checking a balance.** Take `lockSubAccount` before reading a balance you are about to spend from.

## Migrations

Add a new numbered file in `migrations/`; never edit one that has been released, because deployments record applied migrations by file name. When a migration adds a column that events could fill, backfill it from `chain_events` in the same file (see `002_payout_tx_hashes.sql`).

## API changes

- Errors are `ServiceError`s with a stable `code`. Clients match on codes, so don't rename them.
- Every route that moves money takes an idempotency key.
- Add a test in `test/api.test.ts` for new routes: authentication, validation and the error codes they return.
- Update the API table in the README and `docs/openapi.yaml`. A test compares the OpenAPI paths with the registered routes.

## Tests

- Pure logic (event decoding, postings, units) gets unit tests with no database.
- Ledger behaviour gets a Postgres test in `test/ledger.test.ts` that applies real decoded events.
- The API is tested over HTTP with `app.inject` and fake services.

## Commits and pull requests

- One-line commit messages in the imperative ("Keep the queue and cancel transactions…").
- Keep pull requests focused, and say which test covers the change.

## Keys

Never commit secret keys or `.env` files. Testnet keys for a Muxbook deployment belong to that deployment only; don't reuse keys from other projects.

## Security

Please don't open public issues for vulnerabilities. Use GitHub's private vulnerability reporting on this repo, or contact the maintainers listed on the [muxbook organisation](https://github.com/muxbook) profile.
