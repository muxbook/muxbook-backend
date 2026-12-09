import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { every } from "../src/app.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("every", () => {
  it("runs at once, then again after each interval", async () => {
    const task = vi.fn(async () => {});
    const stop = every("t", 1_000, task);
    await vi.advanceTimersByTimeAsync(0);
    expect(task).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(task).toHaveBeenCalledTimes(3);
    await stop();
  });

  it("never overlaps itself: a slow run delays the next one", async () => {
    let running = 0;
    let most = 0;
    const task = async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      running--;
    };
    const stop = every("t", 1_000, task);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(most).toBe(1);
    const stopping = stop();
    await vi.advanceTimersByTimeAsync(5_000); // let the run in progress finish
    await stopping;
  });

  it("logs a failure and keeps going", async () => {
    const task = vi.fn(async () => {
      throw new Error("rpc down");
    });
    const stop = every("indexer", 1_000, task);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(task).toHaveBeenCalledTimes(3);
    expect(console.error).toHaveBeenCalledWith("[indexer] rpc down");
    await stop();
  });

  it("stops scheduling, and waits for a run in progress to finish", async () => {
    let finished = false;
    const task = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      finished = true;
    });
    const stop = every("t", 1_000, task);
    await vi.advanceTimersByTimeAsync(1_000); // the first run is mid-way

    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    await stopping;
    expect(finished).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it("stops at once when nothing is running", async () => {
    const stop = every("t", 1_000, async () => {});
    await vi.advanceTimersByTimeAsync(0);
    await expect(stop()).resolves.toBeUndefined();
  });
});
