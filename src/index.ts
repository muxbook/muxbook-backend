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

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal}: stopping`);
  // A second signal, or a task that never ends, must not hang the process.
  const giveUp = setTimeout(() => {
    console.error("shutdown took more than 20 seconds; exiting anyway");
    process.exit(1);
  }, 20_000);
  giveUp.unref();

  // Stop taking requests, let running tasks finish, then close the database.
  await server.close();
  await Promise.all(stops.map((stop) => stop()));
  await app.pool.end();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
