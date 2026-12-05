// Transaction history, as the indexer reads it: the finalized signatures that mention an address, and finalized
// transactions with what per-instruction attribution needs beyond @parallax/chain's FetchedTransaction (the top-level
// instructions, and each inner instruction's stack height). RpcHistory reads them through RpcChain's retrying,
// failing-over `call`; tests implement History over LiteSVM.
//
// @parallax/chain has no history reads yet; this is the shape requested for it (see DESIGN.md / the slice report).

import type { RpcChain } from "@parallax/chain";
import { PublicKey, type Connection } from "@solana/web3.js";
import { z } from "zod";

/** A signature that mentions an address, newest first in listings. */
export type SignatureInfo = { signature: string; slot: number; failed: boolean };

/** An instruction as recorded in a transaction: indexes into its account keys, base58 data. */
export type RecordedInstruction = { programIdIndex: number; accounts: readonly number[]; data: string };

/** An inner instruction with its CPI stack height (top-level instructions are height 1); null if not recorded. */
export type RecordedInnerInstruction = RecordedInstruction & { stackHeight: number | null };

/**
 * A finalized transaction: what transactionEvents reads (a FetchedTransaction; readTransaction passes it on) plus what attribution needs: the
 * top-level instructions and the inner instructions' stack heights.
 */
export type IndexedTransaction = {
  signature: string;
  slot: number;
  blockTime: number | null;
  transaction: {
    message: {
      staticAccountKeys: readonly PublicKey[];
      addressTableLookups: readonly { writableIndexes: readonly number[]; readonlyIndexes: readonly number[] }[];
      instructions: readonly RecordedInstruction[];
    };
  };
  meta: {
    err: unknown;
    innerInstructions?: readonly { index: number; instructions: readonly RecordedInnerInstruction[] }[] | null;
    loadedAddresses?: { writable: readonly PublicKey[]; readonly: readonly PublicKey[] } | undefined;
  } | null;
};

export interface History {
  /**
   * Finalized signatures mentioning `address`, newest first: older than `before` and newer than `until` (each when
   * given), at most `limit` (getSignaturesForAddress's semantics).
   */
  signatures(address: PublicKey, o: { before?: string; until?: string; limit: number }): Promise<SignatureInfo[]>;
  /** The finalized transaction, or null if the node does not serve it (yet). */
  transaction(signature: string): Promise<IndexedTransaction | null>;
}

const Instruction = z.object({
  programIdIndex: z.int().nonnegative(),
  accounts: z.array(z.int().nonnegative()),
  data: z.string(),
  stackHeight: z.int().nullish(),
});

/** getTransaction's JSON encoding (the fields used). */
const RawTransaction = z.object({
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

const RawResponse = z.union([
  z.object({ result: RawTransaction.nullable() }),
  z.object({ error: z.object({ code: z.number(), message: z.string() }) }),
]);

/** The parsed form of getTransaction's JSON encoding. */
export function indexedTransaction(raw: unknown): IndexedTransaction {
  const t = RawTransaction.parse(raw);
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

/** web3.js's raw JSON-RPC request (its typed getTransaction drops the inner instructions' stack heights). */
type RawRpc = { _rpcRequest(method: string, args: unknown[]): Promise<unknown> };

export class RpcHistory implements History {
  constructor(readonly chain: RpcChain) {}

  async signatures(address: PublicKey, o: { before?: string; until?: string; limit: number }) {
    const found = await this.chain.call("getSignaturesForAddress", (c: Connection) =>
      c.getSignaturesForAddress(
        address,
        {
          limit: o.limit,
          ...(o.before === undefined ? {} : { before: o.before }),
          ...(o.until === undefined ? {} : { until: o.until }),
        },
        "finalized",
      ),
    );
    return found.map((s) => ({ signature: s.signature, slot: s.slot, failed: s.err !== null }));
  }

  async transaction(signature: string): Promise<IndexedTransaction | null> {
    const response = await this.chain.call("getTransaction", async (c: Connection) => {
      const r = RawResponse.parse(
        await (c as unknown as RawRpc)._rpcRequest("getTransaction", [
          signature,
          { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 },
        ]),
      );
      // An RPC error is retried (and fails over) like a transport error.
      if ("error" in r) throw new Error(`getTransaction: ${r.error.code} ${r.error.message}`);
      return r.result;
    });
    if (response === null) return null;
    const tx = indexedTransaction(response);
    if (tx.signature !== signature) throw new Error(`asked for ${signature}, the node served ${tx.signature}`);
    return tx;
  }
}
