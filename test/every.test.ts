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
    stop();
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
    stop();
  });

  it("logs a failure and keeps going", async () => {
    const task = vi.fn(async () => {
      throw new Error("rpc down");
    });
    const stop = every("indexer", 1_000, task);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(task).toHaveBeenCalledTimes(3);
    expect(console.error).toHaveBeenCalledWith("[indexer] rpc down");
    stop();
  });
});
