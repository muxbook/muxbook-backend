/**
 * Testnet only: sends XLM to a Muxbook deposit address the way a customer's
 * wallet would, with a plain SAC `transfer` to a `W…` (or `C…`) address.
 *
 *   npm run demo:deposit -- <W…|C…> <amount in XLM>
 *
 * Uses DEMO_PAYER_SECRET if set; otherwise creates a fresh account and funds
 * it with friendbot.
 */
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from "@stellar/stellar-sdk";

import { parseUnits } from "../src/units.js";

const RPC_URL = process.env.STELLAR_RPC_URL ?? "https://soroban-testnet.stellar.org";
const NATIVE_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

const [destination, amountText] = process.argv.slice(2);
if (!destination || !amountText) {
  console.error("usage: npm run demo:deposit -- <W…|C…> <amount in XLM>");
  process.exit(1);
}
if ((process.env.STELLAR_NETWORK ?? "testnet") !== "testnet") {
  console.error("demo:deposit only runs on testnet");
  process.exit(1);
}

const server = new rpc.Server(RPC_URL);
const payer = process.env.DEMO_PAYER_SECRET ? Keypair.fromSecret(process.env.DEMO_PAYER_SECRET) : Keypair.random();

if (!process.env.DEMO_PAYER_SECRET) {
  await server.fundAddress(payer.publicKey());
  console.log(`funded payer ${payer.publicKey()} with friendbot`);
}

const amount = parseUnits(amountText, 7);
const account = await server.getAccount(payer.publicKey());
const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
  .addOperation(
    new Contract(NATIVE_SAC).call(
      "transfer",
      Address.fromString(payer.publicKey()).toScVal(),
      // CAP-84: a W… destination credits the contract and carries the id in the event.
      Address.fromString(destination).toScVal(),
      nativeToScVal(amount, { type: "i128" }),
    ),
  )
  .setTimeout(60)
  .build();

// The payer is the transaction source, so its authorization comes from the
// envelope signature; simulation fills in the rest.
const prepared = await server.prepareTransaction(tx);
prepared.sign(payer);
const sent = await server.sendTransaction(prepared);
if (sent.status === "ERROR") throw new Error(`rejected: ${sent.errorResult?.result.type}`);
const result = await server.pollTransaction(sent.hash, { attempts: 30 });
if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`transaction ${sent.hash}: ${result.status}`);
console.log(`sent ${amountText} XLM to ${destination}`);
console.log(`tx ${sent.hash} (ledger ${result.ledger})`);
