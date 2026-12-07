import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The database tests share one Postgres database and reset it, so test
    // files must not run at the same time.
    fileParallelism: false,
  },
});
