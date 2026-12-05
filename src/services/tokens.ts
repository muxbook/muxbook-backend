import type { Chain } from "../stellar/chain.js";

export interface TokenInfo {
  token: string;
  symbol: string;
  name: string;
  decimals: number;
}

/** Metadata for the watched tokens, read from chain once and cached. */
export class TokenDirectory {
  private cache = new Map<string, TokenInfo>();

  constructor(
    private readonly chain: Chain,
    private readonly tokens: string[],
  ) {}

  async all(): Promise<TokenInfo[]> {
    return Promise.all(this.tokens.map((token) => this.get(token)));
  }

  async get(token: string): Promise<TokenInfo> {
    const cached = this.cache.get(token);
    if (cached) return cached;
    const metadata = await this.chain.tokenMetadata(token);
    const info = { token, ...metadata };
    this.cache.set(token, info);
    return info;
  }
}
