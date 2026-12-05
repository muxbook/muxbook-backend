import { Address, rpc, xdr } from "@stellar/stellar-sdk";

import { withTransaction, type Pool } from "../db/pool.js";
import { applyEvent } from "../ledger/journal.js";
import type { Chain } from "../stellar/chain.js";
import { decodeEvent, type RawEvent } from "../stellar/events.js";

/** Ledgers per getEvents window. */
const WINDOW = 1000;
/** Events per getEvents page. */
const PAGE_LIMIT = 1000;

export interface IndexerStatus {
  lastLedger: number | null;
  latestLedger: number | null;
  lagLedgers: number | null;
  lastError: string | null;
  lastRunAt: string | null;
}

/**
 * Reads events from Stellar RPC and applies them to the ledger.
 *
 * Two filters cover everything that changes the books:
 *  1. every event of the omnibus account (payouts, book transfers, config);
 *  2. watched-token events that move funds into the account: `transfer` and
 *     `mint` to it, and `clawback` from it.
 *
 * Progress is a ledger number. Each step reads one window of ledgers in full,
 * then commits the events and the new position together, so after a crash
 * the indexer resumes exactly where the last commit left off.
 */
export class Indexer {
  private readonly tokens: ReadonlySet<string>;
  private readonly filters: rpc.Api.EventFilter[];
  private queue: Promise<unknown> = Promise.resolve();
  private status: IndexerStatus = {
    lastLedger: null,
    latestLedger: null,
    lagLedgers: null,
    lastError: null,
    lastRunAt: null,
  };

  constructor(
    private readonly pool: Pool,
    private readonly chain: Chain,
    tokens: string[],
    private readonly startLedger: number,
    private readonly webhooks: boolean,
  ) {
    this.tokens = new Set(tokens);
    this.filters = eventFilters(chain.omnibusId, tokens);
  }

  getStatus(): IndexerStatus {
    return { ...this.status };
  }

  /**
   * Indexes until it reaches the latest ledger. Calls are serialized, so the
   * poll loop and the reconciler can both call this safely.
   */
  catchUp(): Promise<number> {
    const run = this.queue.then(() => this.runCatchUp());
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The last fully indexed ledger, from the database. */
  async lastLedger(): Promise<number> {
    const result = await this.pool.query<{ last_ledger: number }>("select last_ledger from indexer_state where id = 1");
    return result.rows[0]?.last_ledger ?? this.startLedger - 1;
  }

  private async runCatchUp(): Promise<number> {
    try {
      let last = await this.lastLedger();
      const latest = await this.chain.latestLedger();
      while (last < latest) {
        last = await this.step(last + 1, Math.min(latest, last + WINDOW));
      }
      this.status = {
        lastLedger: last,
        latestLedger: latest,
        lagLedgers: latest - last,
        lastError: null,
        lastRunAt: new Date().toISOString(),
      };
      return last;
    } catch (error) {
      this.status = { ...this.status, lastError: (error as Error).message, lastRunAt: new Date().toISOString() };
      throw error;
    }
  }

  /** Indexes ledgers `from` through `to` (inclusive) and returns `to`. */
  private async step(from: number, to: number): Promise<number> {
    const events = await this.fetchRange(from, to);
    await withTransaction(this.pool, async (client) => {
      for (const raw of events) {
        const event = decodeEvent(raw, this.chain.omnibusId, this.tokens);
        if (event) await applyEvent(client, raw, event, { webhooks: this.webhooks });
      }
      await client.query(
        `insert into indexer_state (id, last_ledger, updated_at) values (1, $1, now())
         on conflict (id) do update set last_ledger = excluded.last_ledger, updated_at = now()`,
        [to],
      );
    });
    this.status = { ...this.status, lastLedger: to };
    return to;
  }

  private async fetchRange(from: number, to: number): Promise<RawEvent[]> {
    const out: RawEvent[] = [];
    // endLedger is exclusive.
    let page = await this.chain.server.getEvents({
      startLedger: from,
      endLedger: to + 1,
      filters: this.filters,
      limit: PAGE_LIMIT,
    });
    for (;;) {
      let pastEnd = false;
      for (const event of page.events) {
        if (event.ledger > to) {
          pastEnd = true;
          break;
        }
        const raw = toRawEvent(event);
        if (raw) out.push(raw);
      }
      if (pastEnd || page.events.length < PAGE_LIMIT) break;
      // A cursor request can't carry endLedger; events past `to` are dropped
      // above and picked up by the next window.
      page = await this.chain.server.getEvents({ cursor: page.cursor, filters: this.filters, limit: PAGE_LIMIT });
    }
    return out;
  }
}

/** Builds the two getEvents filters. Topic segments are base64 XDR ScVals. */
export function eventFilters(omnibus: string, tokens: string[]): rpc.Api.EventFilter[] {
  const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR("base64");
  const self = Address.fromString(omnibus).toScVal().toXDR("base64");
  return [
    { type: "contract", contractIds: [omnibus] },
    {
      type: "contract",
      contractIds: tokens,
      topics: [
        [sym("transfer"), "*", self, "**"],
        [sym("mint"), self, "**"],
        [sym("clawback"), self, "**"],
      ],
    },
  ];
}

function toRawEvent(event: rpc.Api.EventResponse): RawEvent | null {
  // Older RPC servers also return events from failed calls; skip those.
  if (event.inSuccessfulContractCall === false) return null;
  const contractId = event.contractId?.contractId();
  if (!contractId) return null;
  return {
    id: event.id,
    ledger: event.ledger,
    ledgerClosedAt: event.ledgerClosedAt,
    txHash: event.txHash,
    contractId,
    topics: event.topic,
    value: event.value,
  };
}
