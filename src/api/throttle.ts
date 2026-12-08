/**
 * Limits failed API-key attempts per client address. Kept in memory: it
 * resets on restart and is per process. It slows key guessing; it does not
 * replace keeping the API on a private network.
 *
 * `overall` is optional and off by default here. A cap across all clients
 * would let one client lock the legitimate ones out, and the address the API
 * sees is the socket's, which a client can't spoof.
 */
export interface Throttle {
  /** Seconds until another attempt is allowed, or 0 if one is. */
  blockedFor(client: string, now?: number): number;
  fail(client: string, now?: number): void;
  succeed(client: string): void;
}

export function createThrottle(options: { perClient: number; overall?: number; windowMs: number }): Throttle {
  const perClient = new Map<string, number[]>();
  let overall: number[] = [];

  const recent = (times: number[], now: number) => times.filter((t) => now - t < options.windowMs);
  const wait = (count: number, limit: number, times: number[], now: number) =>
    count >= limit ? Math.max(1, Math.ceil((times[0]! + options.windowMs - now) / 1000)) : 0;

  return {
    blockedFor(client, now = Date.now()) {
      const mine = recent(perClient.get(client) ?? [], now);
      overall = recent(overall, now);
      return Math.max(wait(mine.length, options.perClient, mine, now), wait(overall.length, options.overall ?? Infinity, overall, now));
    },
    fail(client, now = Date.now()) {
      perClient.set(client, [...recent(perClient.get(client) ?? [], now), now]);
      overall = [...recent(overall, now), now];
      if (perClient.size > 1000) {
        for (const [key, times] of perClient) if (recent(times, now).length === 0) perClient.delete(key);
      }
    },
    succeed(client) {
      perClient.delete(client);
    },
  };
}
