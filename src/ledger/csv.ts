/** Minimal CSV writer (RFC 4180): quotes fields containing commas, quotes or newlines. */
export function toCsv(header: string[], rows: string[][]): string {
  const field = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  return [header, ...rows].map((row) => row.map(field).join(",")).join("\r\n") + "\r\n";
}

/**
 * Spreadsheet programs run text that starts with = + - or @ as a formula.
 * Free text (labels, descriptions) is prefixed with a quote so it stays text.
 */
export function safeCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}
