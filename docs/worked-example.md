# A worked example

The ten journal entries the ledger holds after the testnet run described in the [README](../README.md#testnet-run), each with its postings. Amounts are XLM; debits are positive, credits negative. Every entry sums to zero.

| # | Ledger | Event | Debit | Credit |
|---|---|---|---|---|
| 1 | 6097427 | Deposit to `W…(C, 1)` | `onchain` 600 | `sub:1` 600 |
| 2 | 6097429 | Deposit to `W…(C, 2)` | `onchain` 150 | `sub:2` 150 |
| 3 | 6097431 | Deposit to the plain `C…` | `onchain` 25 | `sub:0` 25 |
| 4 | 6097439 | `payout_sent` 1, from sub-account 1 | `sub:1` 50 | `onchain` 50 |
| 5 | 6097440 | `payout_queued` 2, from sub-account 1 | `sub:1` 300 | `pending` 300 |
| 6 | 6097441 | `payout_queued` 3, from sub-account 2 | `sub:2` 10 | `pending` 10 |
| 7 | 6097445 | `payout_cancelled` 3 | `pending` 10 | `sub:2` 10 |
| 8 | 6097446 | `book_transfer` 0 → 2 (assigns the suspense deposit) | `sub:0` 25 | `sub:2` 25 |
| 9 | 6097504 | `payout_sent` 2 (the queued payout, after its timelock) | `pending` 300 | `onchain` 300 |
| 10 | 6101152 | `payout_sent` 4, from sub-account 2 | `sub:2` 5 | `onchain` 5 |

## Balances after entry 10

Sum the postings per account:

| Account | Sum | Reads as |
|---|---|---|
| `onchain` | +420 | The account holds 420 XLM |
| `sub:1` | −250 | The account owes customer 1 250 XLM (600 − 50 − 300) |
| `sub:2` | −170 | The account owes customer 2 170 XLM (150 + 25 − 5) |
| `sub:0` | 0 | Suspense is empty: the 25 XLM was assigned in entry 8 |
| `pending` | 0 | Nothing is waiting in the queue |

The ledger is balanced when what the account owes equals what it holds: 250 + 170 + 0 + 0 = 420. The reconciler then checks the left side against the token contract's `balance(C…)` at the same ledger, and got 420 as well.

## Things the example shows

- **A queued payout moves money twice.** Entry 5 takes it from the customer into `pending` the moment it is queued, so the customer can't spend it again; entry 9 releases it from `pending` when it is sent. Had it been cancelled (as payout 3 was, in entry 7) it would have returned to the customer.
- **Suspense is temporary.** A deposit to the plain address belongs to nobody until someone decides who. Entry 3 books it to `sub:0`; entry 8 moves it with an on-chain book transfer so the decision is part of the public record.
- **Only some events touch `onchain`.** Deposits (1–3) and sends (4, 9, 10) change what the account holds. Queueing, cancelling and book transfers only move claims between customers and `pending`, so `onchain` is unchanged by entries 5–8, and the token balance doesn't move either.

To see the same data live, run `psql` against the database and sum `postings` by account, or open the Customer pages in [muxbook-frontend](https://github.com/muxbook/muxbook-frontend).
