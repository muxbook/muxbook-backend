import { describe, expect, it } from "vitest";

import { safeCell, toCsv } from "../src/ledger/csv.js";

describe("toCsv", () => {
  it("writes a header and CRLF-separated rows", () => {
    expect(toCsv(["a", "b"], [["1", "2"]])).toBe("a,b\r\n1,2\r\n");
  });
  it("quotes fields with commas, quotes and newlines", () => {
    expect(toCsv(["x"], [["a,b"], ['say "hi"'], ["line\nbreak"]])).toBe('x\r\n"a,b"\r\n"say ""hi"""\r\n"line\nbreak"\r\n');
  });
  it("writes just the header when there are no rows", () => {
    expect(toCsv(["a"], [])).toBe("a\r\n");
  });
});

describe("safeCell", () => {
  it("defuses spreadsheet formulas", () => {
    for (const text of ["=SUM(A1)", "+1", "-1", "@cmd", "\tx"]) expect(safeCell(text)).toBe(`'${text}`);
  });
  it("leaves ordinary text alone", () => {
    expect(safeCell("Deposit of 5.00")).toBe("Deposit of 5.00");
  });
});
