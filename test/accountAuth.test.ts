import {
  Address,
  Keypair,
  Networks,
  buildAuthorizationEntryPreimage,
  hash,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import { isEntryFor, signOmnibusEntry } from "../src/stellar/accountAuth.js";
import { randomContract, u64 } from "./helpers.js";

function unsignedEntry(omnibus: string): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(omnibus).toScAddress(),
        nonce: 123n,
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(omnibus).toScAddress(),
          functionName: "pause",
          args: [u64(1n)],
        }),
      ),
      subInvocations: [],
    }),
  });
}

describe("signOmnibusEntry", () => {
  it("signs with every key, sorted by public key, in the account's format", async () => {
    const omnibus = randomContract();
    const signers = [Keypair.random(), Keypair.random(), Keypair.random()];
    const entry = unsignedEntry(omnibus);

    // Pass a duplicate to check it is dropped.
    const signed = await signOmnibusEntry(entry, [...signers, signers[0]!], 5000, Networks.TESTNET, omnibus);

    const credentials = signed.credentials;
    if (credentials.type !== "sorobanCredentialsAddress") throw new Error("wrong credential type");
    expect(credentials.address.signatureExpirationLedger).toBe(5000);

    const signature = credentials.address.signature;
    if (signature.type !== "scvVec") throw new Error("signature should be a vector");
    const items = signature.vec ?? [];
    expect(items).toHaveLength(3);

    const payload = hash(buildAuthorizationEntryPreimage(signed, 5000, Networks.TESTNET).toXdr());
    const keys: Buffer[] = [];
    for (const item of items) {
      if (item.type !== "scvMap") throw new Error("each signature should be a map");
      const [pk, sig] = item.map ?? [];
      expect(pk!.key.type === "scvSymbol" && pk!.key.sym.toString()).toBe("public_key");
      expect(sig!.key.type === "scvSymbol" && sig!.key.sym.toString()).toBe("signature");
      if (pk!.val.type !== "scvBytes" || sig!.val.type !== "scvBytes") throw new Error("expected bytes");
      const publicKey = Buffer.from(pk!.val.bytes.value);
      keys.push(publicKey);
      const keypair = signers.find((s) => Buffer.from(s.rawPublicKey()).equals(publicKey));
      expect(keypair).toBeTruthy();
      expect(keypair!.verify(Buffer.from(payload), Buffer.from(sig!.val.bytes.value))).toBe(true);
    }
    const sorted = [...keys].sort(Buffer.compare);
    expect(keys).toEqual(sorted);

    // The input entry is left as it was.
    if (entry.credentials.type !== "sorobanCredentialsAddress") throw new Error("wrong credential type");
    expect(entry.credentials.address.signature.type).toBe("scvVoid");
  });

  it("recognises entries for the omnibus account", () => {
    const omnibus = randomContract();
    expect(isEntryFor(unsignedEntry(omnibus), omnibus)).toBe(true);
    expect(isEntryFor(unsignedEntry(omnibus), randomContract())).toBe(false);
  });
});
