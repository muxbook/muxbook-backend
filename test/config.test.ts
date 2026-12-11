import { Networks } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { randomContract } from "./helpers.js";

const secret = (n: number) => "S" + "A".repeat(54) + String.fromCharCode(65 + n);

const valid = (): NodeJS.ProcessEnv => ({
  DATABASE_URL: "postgres://localhost/muxbook",
  API_KEY: "0123456789abcdef",
  STELLAR_RPC_URL: "https://soroban-testnet.stellar.org",
  OMNIBUS_CONTRACT_ID: randomContract(),
  WATCH_TOKENS: randomContract(),
  START_LEDGER: "6097043",
  FEE_PAYER_SECRET: secret(0),
  OPERATOR_SECRETS: secret(1),
});

describe("loadConfig", () => {
  it("applies defaults and converts types", () => {
    const config = loadConfig(valid());
    expect(config).toMatchObject({
      HOST: "127.0.0.1",
      PORT: 4000,
      STELLAR_NETWORK: "testnet",
      START_LEDGER: 6097043,
      INDEXER_POLL_MS: 4000,
      networkPassphrase: Networks.TESTNET,
    });
    expect(config.WATCH_TOKENS).toHaveLength(1);
    expect(config.WEBHOOK_URL).toBeUndefined();
  });

  it("uses the public network passphrase on mainnet", () => {
    expect(loadConfig({ ...valid(), STELLAR_NETWORK: "mainnet" }).networkPassphrase).toBe(Networks.PUBLIC);
  });

  it("splits comma-separated token and operator lists, ignoring spaces", () => {
    const [a, b] = [randomContract(), randomContract()];
    const config = loadConfig({ ...valid(), WATCH_TOKENS: ` ${a} , ${b} `, OPERATOR_SECRETS: `${secret(1)},${secret(2)}` });
    expect(config.WATCH_TOKENS).toEqual([a, b]);
    expect(config.OPERATOR_SECRETS).toHaveLength(2);
  });

  it("reports every problem at once, by variable name", () => {
    expect(() => loadConfig({})).toThrowError(/DATABASE_URL[\s\S]*API_KEY[\s\S]*OMNIBUS_CONTRACT_ID[\s\S]*FEE_PAYER_SECRET/);
  });

  it.each([
    ["a short API key", { API_KEY: "short" }, "API_KEY"],
    ["an account address as the contract id", { OMNIBUS_CONTRACT_ID: "G" + "A".repeat(55) }, "OMNIBUS_CONTRACT_ID"],
    ["a public key as a secret", { FEE_PAYER_SECRET: "G" + "A".repeat(55) }, "FEE_PAYER_SECRET"],
    ["a contract id that is not a token list", { WATCH_TOKENS: "nope" }, "WATCH_TOKENS"],
    ["an empty token list", { WATCH_TOKENS: " , " }, "WATCH_TOKENS"],
    ["more than five tokens", { WATCH_TOKENS: Array.from({ length: 6 }, randomContract).join(",") }, "WATCH_TOKENS"],
    ["an unknown network", { STELLAR_NETWORK: "devnet" }, "STELLAR_NETWORK"],
    ["a non-numeric start ledger", { START_LEDGER: "soon" }, "START_LEDGER"],
    ["a webhook secret that is too short", { WEBHOOK_SECRET: "short" }, "WEBHOOK_SECRET"],
  ])("rejects %s", (_name, override, variable) => {
    expect(() => loadConfig({ ...valid(), ...override })).toThrowError(new RegExp(variable));
  });

  it("needs the webhook URL and secret together", () => {
    const url = { WEBHOOK_URL: "https://example.com/hook" };
    const secretOnly = { WEBHOOK_SECRET: "0123456789abcdef" };
    expect(() => loadConfig({ ...valid(), ...url })).toThrow(/WEBHOOK_SECRET: set WEBHOOK_URL and WEBHOOK_SECRET together/);
    expect(() => loadConfig({ ...valid(), ...secretOnly })).toThrow(/WEBHOOK_URL: set WEBHOOK_URL and WEBHOOK_SECRET together/);
    expect(loadConfig({ ...valid(), ...url, ...secretOnly }).WEBHOOK_URL).toBe("https://example.com/hook");
  });

  it("allows an http webhook on testnet but not on mainnet", () => {
    const hook = { WEBHOOK_URL: "http://localhost:9000/hook", WEBHOOK_SECRET: "0123456789abcdef" };
    expect(loadConfig({ ...valid(), ...hook }).WEBHOOK_URL).toBe("http://localhost:9000/hook");
    expect(() => loadConfig({ ...valid(), ...hook, STELLAR_NETWORK: "mainnet" })).toThrow(/must use https on mainnet/);
  });

  it("refuses a webhook URL that is not http(s)", () => {
    const hook = { WEBHOOK_URL: "ftp://example.com/hook", WEBHOOK_SECRET: "0123456789abcdef" };
    expect(() => loadConfig({ ...valid(), ...hook })).toThrow(/must be an http\(s\) URL/);
  });

  it("never prints a secret value in its error", () => {
    const bad = "SNOTAREALKEY";
    try {
      loadConfig({ ...valid(), FEE_PAYER_SECRET: bad });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain(bad);
    }
  });
});
