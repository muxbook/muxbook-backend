/** "100.5" with 7 decimals → 1005000000n. Plain integers are taken as decimals too. */
export function parseUnits(input: string, decimals: number): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(input.trim());
  if (!match) throw new Error(`not an amount: ${input}`);
  const [, whole, fraction = ""] = match;
  if (fraction.length > decimals) throw new Error(`${input} has more than ${decimals} decimals`);
  return BigInt(whole! + fraction.padEnd(decimals, "0"));
}

/** 1005000000n with 7 decimals → "100.5". */
export function formatUnits(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}
