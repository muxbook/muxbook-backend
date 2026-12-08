import { describe, expect, it } from "vitest";

import { createThrottle } from "../src/api/throttle.js";

describe("throttle", () => {
  it("blocks a client after its failures reach the limit, for the rest of the window", () => {
    const t = createThrottle({ perClient: 3, windowMs: 60_000 });
    for (let i = 0; i < 3; i++) {
      expect(t.blockedFor("a", 1_000)).toBe(0);
      t.fail("a", 1_000);
    }
    expect(t.blockedFor("a", 1_000)).toBe(60);
    expect(t.blockedFor("a", 59_000)).toBe(2);
    expect(t.blockedFor("a", 61_000)).toBe(0);
  });

  it("does not affect other clients, and has no cap across clients by default", () => {
    const t = createThrottle({ perClient: 2, windowMs: 60_000 });
    for (let i = 0; i < 50; i++) {
      t.fail(`client-${i}`, 0);
      t.fail(`client-${i}`, 0);
    }
    expect(t.blockedFor("client-0", 1)).toBeGreaterThan(0);
    expect(t.blockedFor("a-legitimate-client", 1)).toBe(0);
  });

  it("applies an overall cap when one is configured", () => {
    const t = createThrottle({ perClient: 5, overall: 4, windowMs: 60_000 });
    for (let i = 0; i < 4; i++) t.fail(`c${i}`, 0);
    expect(t.blockedFor("new", 1)).toBeGreaterThan(0);
  });

  it("forgets a client's failures after a success", () => {
    const t = createThrottle({ perClient: 2, windowMs: 60_000 });
    t.fail("a", 0);
    t.succeed("a");
    t.fail("a", 0);
    expect(t.blockedFor("a", 1)).toBe(0);
  });
});
