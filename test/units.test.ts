import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { formatUnits, parseUnits } from "../src/units.js";
import { backoffSeconds, signPayload } from "../src/webhooks/dispatcher.js";

describe("units", () => {
  it("parses decimal amounts into base units", () => {
    expect(parseUnits("100", 7)).toBe(1_000_000_000n);
    expect(parseUnits("0.0000001", 7)).toBe(1n);
    expect(parseUnits("12.5", 7)).toBe(125_000_000n);
    expect(() => parseUnits("1.00000001", 7)).toThrow();
    expect(() => parseUnits("-1", 7)).toThrow();
  });

  it("formats base units", () => {
    expect(formatUnits(1_000_000_000n, 7)).toBe("100");
    expect(formatUnits(1n, 7)).toBe("0.0000001");
    expect(formatUnits(125_000_000n, 7)).toBe("12.5");
    expect(formatUnits(-5n, 2)).toBe("-0.05");
  });
});

describe("webhooks", () => {
  it("signs t.body with HMAC-SHA256", () => {
    const header = signPayload("secret-secret-secret", '{"a":1}', 1700000000);
    const expected = createHmac("sha256", "secret-secret-secret").update('1700000000.{"a":1}').digest("hex");
    expect(header).toBe(`t=1700000000,v1=${expected}`);
  });

  it("backs off exponentially up to an hour", () => {
    expect([1, 2, 3, 4].map(backoffSeconds)).toEqual([10, 20, 40, 80]);
    expect(backoffSeconds(20)).toBe(3600);
  });
});
