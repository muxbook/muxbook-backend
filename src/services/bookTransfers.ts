import { createHash } from "node:crypto";

import type { Keypair } from "@stellar/stellar-sdk";

import { withTransaction, type Pool } from "../db/pool.js";
import { availableBalance, lockSubAccount } from "../ledger/journal.js";
import { scv, type Chain } from "../stellar/chain.js";
import { OutcomeUnknownError } from "../stellar/contractErrors.js";
import { conflict, invalid, notFound, unprocessable } from "./errors.js";

export interface BookTransfer {
  id: string;
  idempotencyKey: string;
  fromSub: string;
  toSub: string;
  token: string;
  amount: string;
  reference: string;
  state: "submitting" | "submitted" | "recorded" | "failed";
  txHash: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

interface BookTransferRow {
  id: string;
  idempotency_key: string;
  from_sub: string;
  to_sub: string;
  token: string;
  amount: string;
  reference: string;
  state: BookTransfer["state"];
  tx_hash: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

export function bookReferenceFor(idempotencyKey: string): string {
  return createHash("sha256").update(`muxbook:book:${idempotencyKey}`).digest("hex");
}

/**
 * Moves funds between two sub-accounts without moving tokens. The omnibus
 * account emits a `book_transfer` event so the move is on the public record,
 * and the indexer books it from that event.
 *
 * Assigning a deposit that landed in suspense (sub-account 0) to the right
 * customer is a book transfer from sub-account 0.
 */
export class BookTransfers {
  constructor(
    private readonly pool: Pool,
    private readonly chain: Chain,
    private readonly operators: Keypair[],
    private readonly tokens: ReadonlySet<string>,
  ) {}

  async create(input: {
    idempotencyKey: string;
    fromSub: bigint;
    toSub: bigint;
    token: string;
    amount: bigint;
  }): Promise<BookTransfer> {
    if (!input.idempotencyKey || input.idempotencyKey.length > 200) {
      throw invalid("idempotencyKey must be 1–200 characters");
    }
    if (!this.tokens.has(input.token)) throw invalid(`token ${input.token} is not watched by this service`);
    if (input.amount <= 0n) throw invalid("amount must be positive");
    if (input.fromSub === input.toSub) throw invalid("fromSub and toSub must differ");
    for (const id of [input.fromSub, input.toSub]) {
      if (id < 0n || id > 0xffffffffffffffffn) throw invalid("sub-account ids must be u64");
    }
    if (input.toSub !== 0n) {
      const exists = await this.pool.query("select 1 from customers where sub_id = $1", [input.toSub.toString()]);
      if (!exists.rowCount) throw unprocessable("unknown_customer", `sub-account ${input.toSub} is not a registered customer`);
    }

    const existing = await this.findByKey(input.idempotencyKey);
    if (existing) {
      const same =
        existing.fromSub === input.fromSub.toString() &&
        existing.toSub === input.toSub.toString() &&
        existing.token === input.token &&
        existing.amount === input.amount.toString();
      if (!same) throw conflict("idempotency_key_reused", "this idempotencyKey was used for a different transfer");
      return existing;
    }

    const reference = bookReferenceFor(input.idempotencyKey);
    const created = await withTransaction(this.pool, async (client) => {
      await lockSubAccount(client, input.fromSub, input.token);
      const available = await availableBalance(client, input.fromSub, input.token);
      if (available < input.amount) {
        throw unprocessable(
          "insufficient_balance",
          `sub-account ${input.fromSub} has ${available} available, ${input.amount} requested`,
        );
      }
      const row = await client.query<BookTransferRow>(
        `insert into book_transfer_requests (idempotency_key, from_sub, to_sub, token, amount, reference, state)
         values ($1, $2, $3, $4, $5, $6, 'submitting')
         on conflict (idempotency_key) do nothing
         returning *`,
        [
          input.idempotencyKey,
          input.fromSub.toString(),
          input.toSub.toString(),
          input.token,
          input.amount.toString(),
          reference,
        ],
      );
      return row.rows[0] ? toBookTransfer(row.rows[0]) : null;
    });
    if (!created) return (await this.findByKey(input.idempotencyKey))!;

    try {
      const result = await this.chain.invokeAsAccount(
        "book_transfer",
        [
          scv.u64(input.fromSub),
          scv.u64(input.toSub),
          scv.address(input.token),
          scv.i128(input.amount),
          scv.bytes32(reference),
        ],
        this.operators,
      );
      await this.pool.query(
        `update book_transfer_requests
            set tx_hash = coalesce(tx_hash, $2),
                state = case when state = 'submitting' then 'submitted' else state end,
                updated_at = now()
          where id = $1`,
        [created.id, result.hash],
      );
    } catch (error) {
      if (error instanceof OutcomeUnknownError) {
        await this.pool.query(
          `update book_transfer_requests
              set state = case when state = 'submitting' then 'submitted' else state end,
                  tx_hash = coalesce(tx_hash, $2), error = $3, updated_at = now()
            where id = $1`,
          [created.id, error.hash, error.message],
        );
      } else {
        await this.pool.query(
          "update book_transfer_requests set state = 'failed', error = $2, updated_at = now() where id = $1 and state = 'submitting'",
          [created.id, (error as Error).message],
        );
      }
    }
    return this.get(created.id);
  }

  /** Same rule as payouts: requests that can no longer land are failed. */
  async expireStale(indexerCaughtUp: boolean): Promise<number> {
    if (!indexerCaughtUp) return 0;
    const result = await this.pool.query(
      `update book_transfer_requests
          set state = 'failed', error = coalesce(error, 'transaction did not land before it expired'), updated_at = now()
        where state in ('submitting', 'submitted') and updated_at < now() - interval '10 minutes'`,
    );
    return result.rowCount ?? 0;
  }

  async get(id: string): Promise<BookTransfer> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound(`book transfer ${id}`);
    const row = await this.pool.query<BookTransferRow>("select * from book_transfer_requests where id = $1", [id]);
    if (!row.rows[0]) throw notFound(`book transfer ${id}`);
    return toBookTransfer(row.rows[0]);
  }

  async list(limit: number, offset: number, subId?: bigint): Promise<BookTransfer[]> {
    const rows = subId === undefined
      ? await this.pool.query<BookTransferRow>(
          "select * from book_transfer_requests order by created_at desc limit $1 offset $2",
          [limit, offset],
        )
      : await this.pool.query<BookTransferRow>(
          `select * from book_transfer_requests where from_sub = $3 or to_sub = $3
            order by created_at desc limit $1 offset $2`,
          [limit, offset, subId.toString()],
        );
    return rows.rows.map(toBookTransfer);
  }

  private async findByKey(key: string): Promise<BookTransfer | null> {
    const row = await this.pool.query<BookTransferRow>(
      "select * from book_transfer_requests where idempotency_key = $1",
      [key],
    );
    return row.rows[0] ? toBookTransfer(row.rows[0]) : null;
  }
}

function toBookTransfer(row: BookTransferRow): BookTransfer {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    fromSub: row.from_sub,
    toSub: row.to_sub,
    token: row.token,
    amount: row.amount,
    reference: row.reference,
    state: row.state,
    txHash: row.tx_hash,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
