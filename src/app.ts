import { Keypair } from "@stellar/stellar-sdk";

import type { Config } from "./config.js";
import { createPool, type Pool } from "./db/pool.js";
import { Indexer } from "./indexer/indexer.js";
import { BookTransfers } from "./services/bookTransfers.js";
import { Customers } from "./services/customers.js";
import { Payouts } from "./services/payouts.js";
import { Reconciler } from "./services/reconciler.js";
import { TokenDirectory } from "./services/tokens.js";
import { Chain } from "./stellar/chain.js";
import { WebhookDispatcher } from "./webhooks/dispatcher.js";

export interface App {
  config: Config;
  pool: Pool;
  chain: Chain;
  indexer: Indexer;
  customers: Customers;
  payouts: Payouts;
  bookTransfers: BookTransfers;
  reconciler: Reconciler;
  tokens: TokenDirectory;
  webhooks: WebhookDispatcher | null;
}

/** Builds every service from the configuration. Starts nothing. */
export function createApp(config: Config, pool: Pool = createPool(config.DATABASE_URL)): App {
  const chain = new Chain(
    config.STELLAR_RPC_URL,
    config.networkPassphrase,
    config.OMNIBUS_CONTRACT_ID,
    Keypair.fromSecret(config.FEE_PAYER_SECRET),
  );
  const operators = config.OPERATOR_SECRETS.map((s) => Keypair.fromSecret(s));
  const tokenSet = new Set(config.WATCH_TOKENS);
  const webhooksOn = Boolean(config.WEBHOOK_URL && config.WEBHOOK_SECRET);

  const indexer = new Indexer(pool, chain, config.WATCH_TOKENS, config.START_LEDGER, webhooksOn);
  return {
    config,
    pool,
    chain,
    indexer,
    customers: new Customers(pool, chain.omnibusId),
    payouts: new Payouts(pool, chain, operators, tokenSet, webhooksOn),
    bookTransfers: new BookTransfers(pool, chain, operators, tokenSet),
    reconciler: new Reconciler(pool, chain, indexer, config.WATCH_TOKENS, webhooksOn),
    tokens: new TokenDirectory(chain, config.WATCH_TOKENS),
    webhooks: webhooksOn ? new WebhookDispatcher(pool, config.WEBHOOK_URL!, config.WEBHOOK_SECRET!) : null,
  };
}

/**
 * Runs `task` every `intervalMs`, never overlapping itself. Returns a stop
 * function: it cancels the next run and resolves once a run already in
 * progress has finished, so shutdown can wait before closing the database.
 */
export function every(name: string, intervalMs: number, task: () => Promise<unknown>): () => Promise<void> {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const tick = () => {
    running = (async () => {
      try {
        await task();
      } catch (error) {
        console.error(`[${name}] ${(error as Error).message}`);
      }
      if (!stopped) timer = setTimeout(tick, intervalMs);
    })();
  };
  timer = setTimeout(tick, 0);
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await running;
  };
}
