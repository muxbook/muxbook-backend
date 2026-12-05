import { Address, Keypair, authorizeEntry, xdr } from "@stellar/stellar-sdk";

/**
 * Signs a Soroban authorization entry for the omnibus account.
 *
 * The account's `__check_auth` expects its signature to be a list of
 * `{ public_key: BytesN<32>, signature: BytesN<64> }` maps, sorted by public
 * key with no duplicates, each signing the 32-byte payload the host passes
 * to `__check_auth`.
 *
 * The SDK's `authorizeEntry` works out that payload (it depends on the
 * credential type), sets the expiration ledger, and returns a signed copy.
 * The callback below supplies the signature in the account's own format.
 */
export function signOmnibusEntry(
  entry: xdr.SorobanAuthorizationEntry,
  signers: Keypair[],
  validUntilLedger: number,
  networkPassphrase: string,
  omnibusId: string,
): Promise<xdr.SorobanAuthorizationEntry> {
  return authorizeEntry(
    entry,
    async (_preimage, payload) => ({ signatureScVal: omnibusSignature(payload, signers), address: omnibusId }),
    validUntilLedger,
    networkPassphrase,
    omnibusId,
  );
}

/** The `Vec<SignerSig>` value the omnibus `__check_auth` expects. */
export function omnibusSignature(payload: Uint8Array, signers: Keypair[]): xdr.ScVal {
  const unique = new Map(signers.map((kp) => [kp.publicKey(), kp]));
  const sorted = [...unique.values()].sort((a, b) => Buffer.compare(a.rawPublicKey(), b.rawPublicKey()));
  return xdr.ScVal.scvVec(
    sorted.map((kp) =>
      // A struct is a map with its field names as keys, sorted:
      // "public_key" < "signature".
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("public_key"), val: xdr.ScVal.scvBytes(kp.rawPublicKey()) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signature"), val: xdr.ScVal.scvBytes(kp.sign(Buffer.from(payload))) }),
      ]),
    ),
  );
}

/** True when the entry asks `address` (a `G…` or `C…`) to authorize. */
export function isEntryFor(entry: xdr.SorobanAuthorizationEntry, address: string): boolean {
  const credentials = entry.credentials;
  switch (credentials.type) {
    case "sorobanCredentialsAddress":
      return Address.fromScAddress(credentials.address.address).toString() === address;
    case "sorobanCredentialsAddressV2":
      return Address.fromScAddress(credentials.addressV2.address).toString() === address;
    default:
      return false;
  }
}
