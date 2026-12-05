import { buildServer } from "./api/server.js";
import { createApp, every } from "./app.js";
import { loadConfig } from "./config.js";
import { migrate } from "./db/migrate.js";

const config = loadConfig();
const app = createApp(config);

const ran = await migrate(app.pool);
if (ran.length) console.log(`migrations applied: ${ran.join(", ")}`);

const server = await buildServer(app);

/** The indexer counts as caught up when it is within a few ledgers of the tip. */
const caughtUp = () => {
  const status = app.indexer.getStatus();
  return status.lagLedgers !== null && status.lagLedgers <= 5 && status.lastError === null;
};

const stops = [
  every("indexer", config.INDEXER_POLL_MS, () => app.indexer.catchUp()),
  every("reconciler", config.RECONCILE_EVERY_MS, () => app.reconciler.runAll()),
  every("payouts", 15_000, async () => {
    await app.payouts.executeDue();
    await app.payouts.expireStale(caughtUp());
    await app.bookTransfers.expireStale(caughtUp());
  }),
];
if (app.webhooks) {
  const dispatcher = app.webhooks;
  stops.push(every("webhooks", config.WEBHOOK_POLL_MS, () => dispatcher.deliverDue()));
}

await server.listen({ host: config.HOST, port: config.PORT });

const shutdown = async () => {
  for (const stop of stops) stop();
  await server.close();
  await app.pool.end();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
