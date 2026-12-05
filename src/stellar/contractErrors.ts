/**
 * The omnibus contract's error codes (see `errors.rs` in muxbook-contracts),
 * so failures can be reported by name.
 */
export const CONTRACT_ERRORS: Record<number, string> = {
  1: "InvalidThresholds",
  2: "DuplicateSigner",
  3: "SignerNotFound",
  4: "WouldBreakThresholds",
  5: "InvalidPolicy",
  10: "NoSignatures",
  11: "SignaturesNotSorted",
  12: "UnknownSigner",
  13: "NotEnoughOperatorSignatures",
  14: "NotEnoughAdminSignatures",
  15: "ExternalCallDenied",
  16: "UnknownFunction",
  20: "Paused",
  21: "NotPaused",
  22: "InvalidAmount",
  23: "TokenNotEnabled",
  24: "AboveMaxPerPayout",
  25: "DailyLimitExceeded",
  26: "MustQueue",
  27: "PayoutNotFound",
  28: "NotYetReleasable",
  29: "SameSubAccount",
};

/** Extracts "Error(Contract, #N)" from a simulation or result message. */
export function contractErrorName(message: string): string | null {
  const match = /Error\(Contract, #(\d+)\)/.exec(message);
  if (!match) return null;
  return CONTRACT_ERRORS[Number(match[1])] ?? `ContractError${match[1]}`;
}

/** The call failed and changed nothing on chain. */
export class ChainError extends Error {
  constructor(
    message: string,
    readonly code: string | null = contractErrorName(message),
  ) {
    super(code ? `${code}: ${message.split("\n")[0]}` : message.split("\n")[0]);
    this.name = "ChainError";
  }
}

/**
 * The transaction was handed to the network but its outcome is unknown (the
 * RPC call failed, or the transaction wasn't found before polling gave up).
 * It may still land; the indexer will tell.
 */
export class OutcomeUnknownError extends Error {
  constructor(
    readonly hash: string,
    message: string,
  ) {
    super(`transaction ${hash}: ${message}`);
    this.name = "OutcomeUnknownError";
  }
}
