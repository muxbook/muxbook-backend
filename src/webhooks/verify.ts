import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * What a webhook receiver runs on each request. It is shipped with the
 * sender so both sides agree on the format; copy it into your receiver.
 *
 * Pass the raw request body exactly as received: parsing and re-serializing
 * JSON changes the bytes, and the signature will not match.
 *
 * Returns "ok", or the reason to reject the request.
 */
export type SignatureCheck = "ok" | "malformed" | "stale" | "mismatch";

export function verifySignature(
  secret: string,
  rawBody: string,
  header: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): SignatureCheck {
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? "");
  if (!match) return "malformed";
  const timestamp = Number(match[1]);
  // A timestamp too far in either direction is a replay or a clock problem.
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return "stale";

  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest();
  const given = Buffer.from(match[2]!, "hex");
  return timingSafeEqual(expected, given) ? "ok" : "mismatch";
}
