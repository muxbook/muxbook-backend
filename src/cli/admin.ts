/**
 * Admin CLI for the omnibus account's configuration.
 *
 *   npm run admin -- info
 *   npm run admin -- set-policy <token> --max <amt> --daily <amt> --delay-above <amt> --delay-seconds <n>
 *   npm run admin -- remove-policy <token>
 *   npm run admin -- pause
 *   npm run admin -- unpause
 *   npm run admin -- add-signer <G…|hex> <admin|operator>
 *   npm run admin -- remove-signer <G…|hex>
 *   npm run admin -- set-thresholds <admin> <operator>
 *   npm run admin -- upgrade <wasm-hash>
 *
 * Amounts are in whole tokens ("100" or "100.5") and are converted to base
 * units with the token's `decimals()`.
 *
 * Admin changes are signed with ADMIN_SECRETS; `pause` (an operator power)
 * is signed with OPERATOR_SECRETS.
 */
import { parseArgs } from "node:util";

import { Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";

import { loadConfig } from "../config.js";
import { wasmHashArg } from "./args.js";
import { scv, Chain } from "../stellar/chain.js";
import { formatUnits, parseUnits } from "../units.js";

const config = loadConfig();
const chain = new Chain(
  config.STELLAR_RPC_URL,
  config.networkPassphrase,
  config.OMNIBUS_CONTRACT_ID,
  Keypair.fromSecret(config.FEE_PAYER_SECRET),
);
const admins = () => {
  if (!config.ADMIN_SECRETS?.length) throw new Error("ADMIN_SECRETS is not set");
  return config.ADMIN_SECRETS.map((s) => Keypair.fromSecret(s));
};
const operators = () => config.OPERATOR_SECRETS.map((s) => Keypair.fromSecret(s));

const [command, ...rest] = process.argv.slice(2);

async function main(): Promise<void> {
  switch (command) {
    case "info":
      return info();
    case "set-policy":
      return setPolicy(rest);
    case "remove-policy":
      return run("remove_policy", [scv.address(need(rest[0], "token"))], admins());
    case "pause":
      return run("pause", [], operators());
    case "unpause":
      return run("unpause", [], admins());
    case "add-signer": {
      const role = need(rest[1], "role");
      if (role !== "admin" && role !== "operator") throw new Error("role must be admin or operator");
      return run("add_signer", [publicKeyArg(need(rest[0], "public key")), roleArg(role)], admins());
    }
    case "remove-signer":
      return run("remove_signer", [publicKeyArg(need(rest[0], "public key"))], admins());
    case "set-thresholds":
      return run(
        "set_thresholds",
        [scv.u32(Number(need(rest[0], "admin threshold"))), scv.u32(Number(need(rest[1], "operator threshold")))],
        admins(),
      );
    case "upgrade":
      // The Wasm must already be uploaded (`stellar contract upload`).
      return run("upgrade", [wasmHashArg(need(rest[0], "Wasm hash"))], admins());
    default:
      console.log(
        "commands: info | set-policy | remove-policy | pause | unpause | add-signer | remove-signer | set-thresholds | upgrade",
      );
      process.exitCode = command ? 1 : 0;
  }
}

async function info(): Promise<void> {
  const [signers, thresholds, paused] = await Promise.all([chain.signers(), chain.thresholds(), chain.isPaused()]);
  console.log(`omnibus     ${chain.omnibusId}`);
  console.log(`network     ${config.STELLAR_NETWORK}`);
  console.log(`paused      ${paused}`);
  console.log(`thresholds  admin ${thresholds.admin}, operator ${thresholds.operator}`);
  console.log("signers");
  for (const s of signers) console.log(`  ${s.role.padEnd(8)} ${s.account}  (${s.publicKey})`);
  for (const token of config.WATCH_TOKENS) {
    const meta = await chain.tokenMetadata(token);
    const fmt = (v: bigint) => `${formatUnits(v, meta.decimals)} ${meta.symbol}`;
    const [policy, window, balance] = await Promise.all([
      chain.policy(token),
      chain.spendWindow(token),
      chain.tokenBalance(token),
    ]);
    console.log(`token ${meta.symbol} ${token}`);
    console.log(`  balance          ${fmt(balance.balance)}`);
    if (!policy) {
      console.log("  policy           none (payouts disabled)");
      continue;
    }
    console.log(`  max per payout   ${fmt(policy.maxPerPayout)}`);
    console.log(`  daily limit      ${fmt(policy.dailyLimit)} (spent ${fmt(window.spent)})`);
    console.log(`  queue above      ${fmt(policy.delayAbove)}, delay ${policy.delaySeconds}s`);
  }
}

async function setPolicy(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      max: { type: "string" },
      daily: { type: "string" },
      "delay-above": { type: "string" },
      "delay-seconds": { type: "string" },
    },
  });
  const token = need(positionals[0], "token");
  const { decimals } = await chain.tokenMetadata(token);
  const units = (name: string, v: string | undefined) => parseUnits(need(v, `--${name}`), decimals);
  const policy = xdr.ScVal.scvMap([
    // Struct fields are encoded as a map with keys in alphabetical order.
    entry("daily_limit", scv.i128(units("daily", values.daily))),
    entry("delay_above", scv.i128(units("delay-above", values["delay-above"]))),
    entry("delay_seconds", scv.u64(BigInt(need(values["delay-seconds"], "--delay-seconds")))),
    entry("max_per_payout", scv.i128(units("max", values.max))),
  ]);
  await run("set_policy", [scv.address(token), policy], admins());
}

async function run(method: string, args: xdr.ScVal[], signers: Keypair[]): Promise<void> {
  const result = await chain.invokeAsAccount(method, args, signers);
  console.log(`${method}: ok in ledger ${result.ledger}, tx ${result.hash}`);
}

// ---------- argument helpers ----------

function need(value: string | undefined, what: string): string {
  if (value === undefined || value === "") throw new Error(`missing ${what}`);
  return value;
}

function entry(key: string, val: xdr.ScVal): xdr.ScMapEntry {
  return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
}

function publicKeyArg(input: string): xdr.ScVal {
  const bytes = StrKey.isValidEd25519PublicKey(input)
    ? StrKey.decodeEd25519PublicKey(input)
    : /^[0-9a-f]{64}$/i.test(input)
      ? Buffer.from(input, "hex")
      : null;
  if (!bytes) throw new Error("public key must be a G… address or 64 hex characters");
  return xdr.ScVal.scvBytes(Buffer.from(bytes));
}

/** A unit enum variant is encoded as a vector holding the variant name. */
function roleArg(role: "admin" | "operator"): xdr.ScVal {
  return nativeToScVal([role === "admin" ? "Admin" : "Operator"], { type: ["symbol"] });
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
