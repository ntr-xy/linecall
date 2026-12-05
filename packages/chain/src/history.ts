// Transaction history at finalized: the signatures that mention an address, and transactions as recorded, with what
// per-instruction readers need beyond what transactionEvents reads (FetchedTransaction): the top-level instructions,
// each inner instruction's CPI stack height, the slot and the block time. RpcChain implements ChainHistory over
// JSON-RPC (getSignaturesForAddress, getTransaction with the JSON encoding, which carries stack heights); LiteSvmChain
// over the transactions it executed.

import { PublicKey } from "@solana/web3.js";
import { z } from "zod";
import type { FetchedTransaction } from "./events";

/**
 * A signature mentioning an address; listings are newest first. `failed`: it executed and failed. `blockTime`: its
 * block's time (unix seconds), null where the node does not know it.
 */
export type SignatureInfo = { signature: string; slot: number; blockTime: number | null; failed: boolean };

/** An instruction as a transaction records it: indexes into its account keys, base58 data. */
export type RecordedInstruction = { programIdIndex: number; accounts: readonly number[]; data: string };

/** An inner instruction with its CPI stack height (a top-level instruction is height 1); null if not recorded. */
export type RecordedInnerInstruction = RecordedInstruction & { stackHeight: number | null };

/** A transaction as recorded at finalized: a FetchedTransaction (what transactionEvents reads), and more. */
export type RecordedTransaction = {
  signature: string;
  slot: number;
  blockTime: number | null;
  transaction: {
    message: FetchedTransaction["transaction"]["message"] & { instructions: readonly RecordedInstruction[] };
  };
  meta: {
    err: unknown;
    innerInstructions?: readonly { index: number; instructions: readonly RecordedInnerInstruction[] }[] | null;
    loadedAddresses?: { writable: readonly PublicKey[]; readonly: readonly PublicKey[] } | undefined;
  } | null;
};

export type HistoryPage = { before?: string; until?: string; limit: number };

export interface ChainHistory {
  /**
   * Finalized signatures mentioning `address`, newest first: older than `before` and newer than `until` (each when
   * given), at most `limit` (getSignaturesForAddress's semantics).
   */
  signaturesFor(address: PublicKey, page: HistoryPage): Promise<SignatureInfo[]>;
  /** The finalized transaction, or null if it is not served (yet). */
  fetchTransaction(signature: string): Promise<RecordedTransaction | null>;
}

const Instruction = z.object({
  programIdIndex: z.int().nonnegative(),
  accounts: z.array(z.int().nonnegative()),
  data: z.string(),
  stackHeight: z.int().nullish(),
});

/** getTransaction's JSON encoding (the fields read). */
const TransactionJson = z.object({
  slot: z.int().nonnegative(),
  blockTime: z.int().nullable(),
  transaction: z.object({
    signatures: z.array(z.string()).min(1),
    message: z.object({
      accountKeys: z.array(z.string()),
      instructions: z.array(Instruction),
      addressTableLookups: z
        .array(z.object({ writableIndexes: z.array(z.int()), readonlyIndexes: z.array(z.int()) }))
        .nullish(),
    }),
  }),
  meta: z
    .object({
      err: z.unknown(),
      innerInstructions: z
        .array(z.object({ index: z.int().nonnegative(), instructions: z.array(Instruction) }))
        .nullish(),
      loadedAddresses: z.object({ writable: z.array(z.string()), readonly: z.array(z.string()) }).nullish(),
    })
    .nullable(),
});

/** getSignaturesForAddress's result (the fields read). */
export const SignaturesJson = z.array(
  z.object({ signature: z.string(), slot: z.int().nonnegative(), blockTime: z.int().nullish(), err: z.unknown() }),
);

/** A transaction from getTransaction's JSON encoding (`encoding: "json"`). */
export function recordedTransactionFromJson(raw: unknown): RecordedTransaction {
  const t = TransactionJson.parse(raw);
  const keys = (list: readonly string[]) => list.map((k) => new PublicKey(k));
  const meta = t.meta;
  return {
    signature: t.transaction.signatures[0]!,
    slot: t.slot,
    blockTime: t.blockTime,
    transaction: {
      message: {
        staticAccountKeys: keys(t.transaction.message.accountKeys),
        addressTableLookups: t.transaction.message.addressTableLookups ?? [],
        instructions: t.transaction.message.instructions.map(({ programIdIndex, accounts, data }) => ({
          programIdIndex,
          accounts,
          data,
        })),
      },
    },
    meta:
      meta === null
        ? null
        : {
            // An absent error field stays undefined, which transactionEvents refuses (it is not success).
            err: meta.err,
            innerInstructions:
              meta.innerInstructions?.map((i) => ({
                index: i.index,
                instructions: i.instructions.map((x) => ({ ...x, stackHeight: x.stackHeight ?? null })),
              })) ?? null,
            loadedAddresses: meta.loadedAddresses
              ? { writable: keys(meta.loadedAddresses.writable), readonly: keys(meta.loadedAddresses.readonly) }
              : undefined,
          },
  };
}

/**
 * `tx` in getTransaction's JSON encoding, the fields `recordedTransactionFromJson` reads: storing this and parsing it
 * back gives the same transaction (a reader that keeps fetched transactions re-reads them without the RPC).
 */
export function recordedTransactionToJson(tx: RecordedTransaction): unknown {
  const { message } = tx.transaction;
  return {
    slot: tx.slot,
    blockTime: tx.blockTime,
    transaction: {
      signatures: [tx.signature],
      message: {
        accountKeys: message.staticAccountKeys.map((k) => k.toBase58()),
        instructions: message.instructions.map(({ programIdIndex, accounts, data }) => ({
          programIdIndex,
          accounts: [...accounts],
          data,
        })),
        addressTableLookups: message.addressTableLookups.map((l) => ({
          writableIndexes: [...l.writableIndexes],
          readonlyIndexes: [...l.readonlyIndexes],
        })),
      },
    },
    meta:
      tx.meta === null
        ? null
        : {
            err: tx.meta.err,
            innerInstructions:
              tx.meta.innerInstructions?.map((i) => ({
                index: i.index,
                instructions: i.instructions.map(({ programIdIndex, accounts, data, stackHeight }) => ({
                  programIdIndex,
                  accounts: [...accounts],
                  data,
                  stackHeight,
                })),
              })) ?? null,
            ...(tx.meta.loadedAddresses
              ? {
                  loadedAddresses: {
                    writable: tx.meta.loadedAddresses.writable.map((k) => k.toBase58()),
                    readonly: tx.meta.loadedAddresses.readonly.map((k) => k.toBase58()),
                  },
                }
              : {}),
          },
  };
}
