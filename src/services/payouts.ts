import { createHash } from "node:crypto";

import type { Keypair } from "@stellar/stellar-sdk";

import { withTransaction, type Client, type Pool } from "../db/pool.js";
import { availableBalance, lockSubAccount } from "../ledger/journal.js";
import { parseAddress } from "../stellar/addresses.js";
import { scv, type Chain } from "../stellar/chain.js";
import { ChainError, OutcomeUnknownError } from "../stellar/contractErrors.js";
import { enqueueWebhook } from "../webhooks/outbox.js";
import { conflict, invalid, notFound, ServiceError, unprocessable } from "./errors.js";

export type PayoutState = "submitting" | "submitted" | "queued" | "sent" | "cancelled" | "failed";

export interface PayoutRequest {
  id: string;
  idempotencyKey: string;
  subId: string;
  token: string;
  destination: string;
  amount: string;
  reference: string;
  mode: "immediate" | "queued";
  state: PayoutState;
  chainPayoutId: string | null;
  releaseAt: string | null;
  /** The latest transaction: the send, or the queue transaction while queued. */
  txHash: string | null;
  /** The transaction that queued the payout, for queued payouts. */
  queueTxHash: string | null;
  /** The transaction that cancelled the payout, once cancelled. */
  cancelTxHash: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePayoutInput {
  idempotencyKey: string;
  subId: bigint;
  token: string;
  destination: string;
  amount: bigint;
  /** Queue the payout even when the policy would allow sending it now. */
  forceQueue?: boolean;
}

interface PayoutRow {
  id: string;
  idempotency_key: string;
  sub_id: string;
  token: string;
  destination: string;
  amount: string;
  reference: string;
  mode: "immediate" | "queued";
  state: PayoutState;
  chain_payout_id: string | null;
  release_at: Date | null;
  tx_hash: string | null;
  queue_tx_hash: string | null;
  cancel_tx_hash: string | null;
  error: string | null;
  created_at: Date;
  updated_at: Date;
}

/** The 32-byte on-chain reference for an idempotency key. */
export function referenceFor(idempotencyKey: string): string {
  return createHash("sha256").update(`muxbook:payout:${idempotencyKey}`).digest("hex");
}

/**
 * Payout requests: checks them against the ledger and the on-chain policy,
 * submits them with the operator keys, and follows them to completion.
 *
 * The contract can't see customer balances (they exist only in this ledger),
 * so the balance check happens here, under a per-sub-account lock, counting
 * payouts still in flight.
 */
export class Payouts {
  constructor(
    private readonly pool: Pool,
    private readonly chain: Chain,
    private readonly operators: Keypair[],
    private readonly tokens: ReadonlySet<string>,
    private readonly webhooks: boolean,
  ) {}

  async create(input: CreatePayoutInput): Promise<PayoutRequest> {
    if (!input.idempotencyKey || input.idempotencyKey.length > 200) {
      throw invalid("idempotencyKey must be 1–200 characters");
    }
    if (!this.tokens.has(input.token)) throw invalid(`token ${input.token} is not watched by this service`);
    if (input.amount <= 0n) throw invalid("amount must be positive");
    if (input.subId < 0n || input.subId > 0xffffffffffffffffn) throw invalid("subId must be a u64");
    const destination = parseAddress(input.destination);
    if (!destination) throw invalid("destination must be a G…, M…, C… or W… address");
    if (destination.base === this.chain.omnibusId) {
      throw invalid("destination is this omnibus account; use a book transfer to move funds between sub-accounts");
    }

    const existing = await this.findByKey(input.idempotencyKey);
    if (existing) {
      const same =
        existing.subId === input.subId.toString() &&
        existing.token === input.token &&
        existing.destination === destination.address &&
        existing.amount === input.amount.toString();
      if (!same) throw conflict("idempotency_key_reused", "this idempotencyKey was used for a different payout");
      return existing;
    }

    const policy = await this.chain.policy(input.token);
    if (!policy) throw unprocessable("token_not_enabled", "the omnibus account has no payout policy for this token");
    if (input.amount > policy.maxPerPayout) {
      throw unprocessable("above_max_per_payout", `amount exceeds the per-payout maximum of ${policy.maxPerPayout}`);
    }
    const mode = input.forceQueue || input.amount > policy.delayAbove ? "queued" : "immediate";
    const reference = referenceFor(input.idempotencyKey);

    const request = await withTransaction(this.pool, async (client) => {
      await lockSubAccount(client, input.subId, input.token);
      const available = await availableBalance(client, input.subId, input.token);
      if (available < input.amount) {
        throw unprocessable(
          "insufficient_balance",
          `sub-account ${input.subId} has ${available} available, ${input.amount} requested`,
        );
      }
      const row = await client.query<PayoutRow>(
        `insert into payout_requests
           (idempotency_key, sub_id, token, destination, amount, reference, mode, state)
         values ($1, $2, $3, $4, $5, $6, $7, 'submitting')
         on conflict (idempotency_key) do nothing
         returning *`,
        [
          input.idempotencyKey,
          input.subId.toString(),
          input.token,
          destination.address,
          input.amount.toString(),
          reference,
          mode,
        ],
      );
      return row.rows[0] ? toPayout(row.rows[0]) : null;
    });
    // Lost a race with an identical request: return that one.
    if (!request) return (await this.findByKey(input.idempotencyKey))!;

    return this.submit(request);
  }

  private async submit(request: PayoutRequest): Promise<PayoutRequest> {
    const method = request.mode === "immediate" ? "payout" : "queue_payout";
    try {
      const result = await this.chain.invokeAsAccount(
        method,
        [
          scv.u64(BigInt(request.subId)),
          scv.address(request.token),
          scv.address(request.destination),
          scv.i128(BigInt(request.amount)),
          scv.bytes32(request.reference),
        ],
        this.operators,
      );
      // The indexer may already have seen the event and moved the state on;
      // only advance from 'submitting'.
      await this.pool.query(
        `update payout_requests
            set tx_hash = coalesce(tx_hash, $2),
                chain_payout_id = coalesce(chain_payout_id, $3),
                state = case when state = 'submitting' then 'submitted' else state end,
                updated_at = now()
          where id = $1`,
        [request.id, result.hash, String(result.returnValue)],
      );
    } catch (error) {
      await this.recordFailure(request.id, error);
    }
    return this.get(request.id);
  }

  /** Cancels a queued payout on chain. The indexer marks it cancelled. */
  async cancel(id: string): Promise<PayoutRequest> {
    const request = await this.get(id);
    if (request.state !== "queued" || !request.chainPayoutId) {
      throw conflict("not_queued", `payout is ${request.state}; only queued payouts can be cancelled`);
    }
    await this.callChain(() =>
      this.chain.invokeAsAccount("cancel_payout", [scv.u64(BigInt(request.chainPayoutId!))], this.operators),
    );
    return this.get(id);
  }

  /** Sends a queued payout whose timelock has passed. Needs no signatures. */
  async execute(id: string): Promise<PayoutRequest> {
    const request = await this.get(id);
    if (request.state !== "queued" || !request.chainPayoutId) {
      throw conflict("not_queued", `payout is ${request.state}; only queued payouts can be executed`);
    }
    if (request.releaseAt && new Date(request.releaseAt).getTime() > Date.now()) {
      throw conflict("not_yet_releasable", `payout can be executed after ${request.releaseAt}`);
    }
    await this.callChain(() => this.chain.invokeUnauthorized("execute_payout", [scv.u64(BigInt(request.chainPayoutId!))]));
    return this.get(id);
  }

  /** Executes every queued payout whose timelock has passed. */
  async executeDue(): Promise<number> {
    const due = await this.pool.query<{ id: string }>(
      "select id from payout_requests where state = 'queued' and release_at <= now() order by release_at limit 10",
    );
    let done = 0;
    for (const row of due.rows) {
      try {
        await this.execute(row.id);
        done += 1;
      } catch (error) {
        // A tightened policy or the daily limit can hold a payout back; it
        // stays queued and is retried on the next pass.
        console.warn(`execute payout ${row.id}: ${(error as Error).message}`);
      }
    }
    return done;
  }

  /**
   * Fails requests stuck in 'submitting' or 'submitted' whose transaction can
   * no longer land. Transactions time out after 2 minutes; once the indexer
   * has caught up past that point without seeing the payout, it never landed.
   */
  async expireStale(indexerCaughtUp: boolean): Promise<number> {
    if (!indexerCaughtUp) return 0;
    return withTransaction(this.pool, async (client) => {
      const expired = await client.query<PayoutRow>(
        `update payout_requests
            set state = 'failed',
                error = coalesce(error, 'transaction did not land before it expired'),
                updated_at = now()
          where state in ('submitting', 'submitted') and updated_at < now() - interval '10 minutes'
          returning *`,
      );
      for (const row of expired.rows) await this.notifyFailed(client, toPayout(row));
      return expired.rowCount ?? 0;
    });
  }

  async get(id: string): Promise<PayoutRequest> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound(`payout ${id}`);
    const row = await this.pool.query<PayoutRow>("select * from payout_requests where id = $1", [id]);
    if (!row.rows[0]) throw notFound(`payout ${id}`);
    return toPayout(row.rows[0]);
  }

  async list(filter: { state?: string; subId?: bigint; limit: number; offset: number }): Promise<PayoutRequest[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.state) {
      params.push(filter.state);
      where.push(`state = $${params.length}`);
    }
    if (filter.subId !== undefined) {
      params.push(filter.subId.toString());
      where.push(`sub_id = $${params.length}`);
    }
    params.push(filter.limit, filter.offset);
    const rows = await this.pool.query<PayoutRow>(
      `select * from payout_requests ${where.length ? `where ${where.join(" and ")}` : ""}
        order by created_at desc limit $${params.length - 1} offset $${params.length}`,
      params,
    );
    return rows.rows.map(toPayout);
  }

  private async findByKey(key: string): Promise<PayoutRequest | null> {
    const row = await this.pool.query<PayoutRow>("select * from payout_requests where idempotency_key = $1", [key]);
    return row.rows[0] ? toPayout(row.rows[0]) : null;
  }

  private async recordFailure(id: string, error: unknown): Promise<void> {
    if (error instanceof OutcomeUnknownError) {
      // Keep the funds reserved: the transaction may still land.
      await this.pool.query(
        `update payout_requests
            set state = case when state = 'submitting' then 'submitted' else state end,
                tx_hash = coalesce(tx_hash, $2), error = $3, updated_at = now()
          where id = $1`,
        [id, error.hash, error.message],
      );
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    await withTransaction(this.pool, async (client) => {
      const row = await client.query<PayoutRow>(
        `update payout_requests set state = 'failed', error = $2, updated_at = now()
          where id = $1 and state = 'submitting' returning *`,
        [id, message],
      );
      if (row.rows[0]) await this.notifyFailed(client, toPayout(row.rows[0]));
    });
  }

  private async notifyFailed(client: Client, payout: PayoutRequest): Promise<void> {
    if (this.webhooks) await enqueueWebhook(client, "payout.failed", payout);
  }

  private async callChain<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ChainError) throw unprocessable(error.code ?? "chain_error", error.message);
      if (error instanceof OutcomeUnknownError) throw new ServiceError(504, "outcome_unknown", error.message);
      throw error;
    }
  }
}

function toPayout(row: PayoutRow): PayoutRequest {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    subId: row.sub_id,
    token: row.token,
    destination: row.destination,
    amount: row.amount,
    reference: row.reference,
    mode: row.mode,
    state: row.state,
    chainPayoutId: row.chain_payout_id,
    releaseAt: row.release_at?.toISOString() ?? null,
    txHash: row.tx_hash,
    queueTxHash: row.queue_tx_hash,
    cancelTxHash: row.cancel_tx_hash,
    error: row.error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}
