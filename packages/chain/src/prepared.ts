// Sending in steps, for callers that must record a transaction before it can exist on chain (a payment that must
// never be made twice): `prepare` builds, signs and simulates it without sending, so its signature can be persisted
// first; `broadcast` sends exactly those bytes until they confirm or their blockhash expires (it never re-signs, so
// there is only ever one transaction to account for); `fate` tells later, from the signature and the blockhash's last
// valid block height alone, whether it confirmed, failed, can never land any more, or may still land. `fate` is the
// only judge of a recorded transaction: what `broadcast` threw says how one broadcast went, not what became of the bytes.

import type { Signer, TransactionInstruction } from "@solana/web3.js";

export type PreparedTransaction = {
  signature: string;
  /** The signed wire bytes. */
  bytes: Uint8Array;
  /** The last block height at which it can land: past it, it never will. */
  lastValidBlockHeight: number;
};

/**
 * confirmed: it executed and succeeded, at confirmed commitment or better; failed: it executed and failed, at
 * confirmed commitment or better (nothing it did stands but its fee); expired: it is nowhere and the finalized block
 * height is past its last valid one, so it never will be; pending: none of these yet (in flight, processed only, or
 * the cluster cannot say yet).
 */
export type TransactionFate = "confirmed" | "failed" | "expired" | "pending";

export interface PreparedSends {
  /** Builds and signs with a fresh blockhash, and simulates (throwing the decoded error). Sends nothing. */
  prepare(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
  ): Promise<PreparedTransaction>;
  /**
   * Broadcasts these bytes until confirmed. Throws TransactionNotLanded once the blockhash has expired with the
   * transaction nowhere, the program's decoded error if it executed and failed, RpcUnavailable if no endpoint answers.
   * Whatever it throws, ask `fate` before treating the transaction as settled.
   */
  broadcast(tx: PreparedTransaction): Promise<void>;
  fate(tx: Pick<PreparedTransaction, "signature" | "lastValidBlockHeight">): Promise<TransactionFate>;
}
