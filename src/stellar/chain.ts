import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import { isEntryFor, signOmnibusEntry } from "./accountAuth.js";
import { ChainError, OutcomeUnknownError } from "./contractErrors.js";

/** How many ledgers a signed authorization stays valid (~5 minutes). */
const AUTH_VALID_LEDGERS = 60;

export interface InvokeResult {
  hash: string;
  ledger: number;
  returnValue: unknown;
}

export interface Signer {
  publicKey: string;
  account: string;
  role: "admin" | "operator";
}

export interface TokenPolicy {
  maxPerPayout: bigint;
  dailyLimit: bigint;
  delayAbove: bigint;
  delaySeconds: bigint;
}

/**
 * Talks to Stellar RPC on behalf of one omnibus account: read-only calls,
 * and transactions that the account itself must authorize.
 */
export class Chain {
  readonly server: rpc.Server;
  readonly omnibus: Contract;
  private txQueue: Promise<unknown> = Promise.resolve();

  constructor(
    rpcUrl: string,
    readonly networkPassphrase: string,
    omnibusContractId: string,
    readonly feePayer: Keypair,
  ) {
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
    this.omnibus = new Contract(omnibusContractId);
  }

  get omnibusId(): string {
    return this.omnibus.contractId();
  }

  /** Simulates a read-only call and returns the decoded result. */
  async read(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
    return (await this.readAt(contractId, method, args)).value;
  }

  /**
   * Like `read`, and also returns the ledger the simulation ran against: the
   * result reflects the state after that ledger closed.
   */
  async readAt(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<{ value: unknown; ledger: number }> {
    const { retval, ledger } = await this.readRaw(contractId, method, args);
    return { value: retval ? scValToNative(retval) : null, ledger };
  }

  /** Simulates a read-only call and returns the undecoded ScVal result. */
  async readRaw(
    contractId: string,
    method: string,
    args: xdr.ScVal[] = [],
  ): Promise<{ retval: xdr.ScVal | null; ledger: number }> {
    // Simulation ignores the sequence number, so no account lookup is needed.
    const source = new Account(this.feePayer.publicKey(), "0");
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new ChainError(sim.error);
    return { retval: sim.result?.retval ?? null, ledger: sim.latestLedger };
  }

  /**
   * The omnibus account's signers. Keys are raw ed25519 public keys, shown
   * both as hex (what the contract stores) and as `G…` strkeys.
   */
  async signers(): Promise<Signer[]> {
    const { retval } = await this.readRaw(this.omnibusId, "signers");
    if (retval?.type !== "scvMap") return [];
    return (retval.map ?? []).map((entry) => {
      if (entry.key.type !== "scvBytes") throw new ChainError("unexpected signer key type");
      const key = Buffer.from(entry.key.bytes.value);
      // A unit enum variant is encoded as a vector holding its name.
      const first = entry.val.type === "scvVec" ? entry.val.vec?.[0] : undefined;
      const role = first?.type === "scvSymbol" ? first.sym.toString() : "Unknown";
      return {
        publicKey: key.toString("hex"),
        account: StrKey.encodeEd25519PublicKey(key),
        role: role === "Admin" ? "admin" : "operator",
      };
    });
  }

  async thresholds(): Promise<{ admin: number; operator: number }> {
    const value = (await this.read(this.omnibusId, "thresholds")) as { admin: number; operator: number };
    return { admin: Number(value.admin), operator: Number(value.operator) };
  }

  async isPaused(): Promise<boolean> {
    return Boolean(await this.read(this.omnibusId, "is_paused"));
  }

  /** Spending in the current 24-hour window for `token`. */
  async spendWindow(token: string): Promise<{ startedAt: bigint; spent: bigint }> {
    const value = (await this.read(this.omnibusId, "spend_window", [Address.fromString(token).toScVal()])) as {
      started_at: bigint;
      spent: bigint;
    };
    return { startedAt: BigInt(value.started_at), spent: BigInt(value.spent) };
  }

  /** SEP-41 metadata. The native asset's contract reports "native". */
  async tokenMetadata(token: string): Promise<{ symbol: string; name: string; decimals: number }> {
    const [symbol, name, decimals] = await Promise.all([
      this.read(token, "symbol"),
      this.read(token, "name"),
      this.read(token, "decimals"),
    ]);
    const sym = String(symbol);
    return {
      symbol: sym === "native" ? "XLM" : sym,
      name: String(name),
      decimals: Number(decimals),
    };
  }

  /** The omnibus account's balance of `token`, and the ledger it was read at. */
  async tokenBalance(token: string): Promise<{ balance: bigint; ledger: number }> {
    const { value, ledger } = await this.readAt(token, "balance", [Address.fromString(this.omnibusId).toScVal()]);
    return { balance: BigInt(value as bigint), ledger };
  }

  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }

  async policy(token: string): Promise<TokenPolicy | null> {
    const value = (await this.read(this.omnibusId, "policy", [Address.fromString(token).toScVal()])) as
      | { max_per_payout: bigint; daily_limit: bigint; delay_above: bigint; delay_seconds: bigint }
      | null;
    if (!value) return null;
    return {
      maxPerPayout: BigInt(value.max_per_payout),
      dailyLimit: BigInt(value.daily_limit),
      delayAbove: BigInt(value.delay_above),
      delaySeconds: BigInt(value.delay_seconds),
    };
  }

  /**
   * Calls a function on the omnibus account that the account must authorize,
   * signs the account's authorization with `signers`, and submits it.
   *
   * Steps: simulate once to get the auth entry (recording mode), sign it,
   * simulate again with the signed entry so `__check_auth` runs and the
   * resource estimate includes it, then assemble, sign the envelope with the
   * fee payer, send, and wait for the result.
   */
  async invokeAsAccount(method: string, args: xdr.ScVal[], signers: Keypair[]): Promise<InvokeResult> {
    return this.invoke(this.omnibus.call(method, ...args), signers);
  }

  /** Calls a function that needs no account authorization (e.g. `execute_payout`). */
  async invokeUnauthorized(method: string, args: xdr.ScVal[]): Promise<InvokeResult> {
    return this.invoke(this.omnibus.call(method, ...args), []);
  }

  /**
   * Transactions from one fee payer must use consecutive sequence numbers, so
   * submissions run one at a time.
   */
  private invoke(operation: xdr.Operation, signers: Keypair[]): Promise<InvokeResult> {
    const run = this.txQueue.then(() => this.submit(operation, signers));
    this.txQueue = run.catch(() => undefined);
    return run;
  }

  private async submit(operation: xdr.Operation, signers: Keypair[]): Promise<InvokeResult> {
    const loaded = await this.server.getAccount(this.feePayer.publicKey());
    const sequence = loaded.sequenceNumber();
    const build = (op: xdr.Operation) =>
      new TransactionBuilder(new Account(this.feePayer.publicKey(), sequence), {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(op)
        .setTimeout(120)
        .build();

    const draft = build(operation);
    const first = await this.server.simulateTransaction(draft);
    if (rpc.Api.isSimulationError(first)) throw new ChainError(first.error);

    let tx = draft;
    let sim: rpc.Api.SimulateTransactionSuccessResponse = first;
    const auth = first.result?.auth ?? [];
    if (auth.length > 0) {
      const validUntil = first.latestLedger + AUTH_VALID_LEDGERS;
      const signed = await Promise.all(
        auth.map((entry) =>
          isEntryFor(entry, this.omnibusId)
            ? signOmnibusEntry(entry, signers, validUntil, this.networkPassphrase, this.omnibusId)
            : entry,
        ),
      );
      const invoke = draft.operations[0] as Operation.InvokeHostFunction;
      tx = build(Operation.invokeHostFunction({ func: invoke.func, auth: signed }));
      const second = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(second)) throw new ChainError(second.error);
      sim = second;
    }

    const prepared = rpc.assembleTransaction(tx, sim).build();
    prepared.sign(this.feePayer);
    const hash = Buffer.from(prepared.hash()).toString("hex");

    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await this.server.sendTransaction(prepared);
    } catch (error) {
      throw new OutcomeUnknownError(hash, `send failed: ${(error as Error).message}`);
    }
    if (sent.status === "ERROR") {
      throw new ChainError(`transaction rejected: ${sent.errorResult?.result.type ?? "unknown"}`);
    }
    if (sent.status === "TRY_AGAIN_LATER") {
      throw new ChainError("transaction rejected: the RPC server asked to try again later");
    }

    let final: rpc.Api.GetTransactionResponse;
    try {
      final = await this.server.pollTransaction(hash, { attempts: 30 });
    } catch (error) {
      throw new OutcomeUnknownError(hash, `polling failed: ${(error as Error).message}`);
    }
    if (final.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      throw new OutcomeUnknownError(hash, "not found yet");
    }
    if (final.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new ChainError(`transaction ${hash} failed: ${diagnosticsOf(final)}`);
    }
    return {
      hash,
      ledger: final.ledger,
      returnValue: final.returnValue ? scValToNative(final.returnValue) : null,
    };
  }
}

function diagnosticsOf(response: rpc.Api.GetFailedTransactionResponse): string {
  const events = rpc.inspectDiagnosticEvents(response);
  const text = JSON.stringify(events, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

// ---------- ScVal builders for omnibus arguments ----------

export const scv = {
  u64: (value: bigint) => nativeToScVal(value, { type: "u64" }),
  u32: (value: number) => nativeToScVal(value, { type: "u32" }),
  i128: (value: bigint) => nativeToScVal(value, { type: "i128" }),
  address: (value: string) => Address.fromString(value).toScVal(),
  bytes32: (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex")),
};
