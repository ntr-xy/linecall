// A Chain over LiteSVM, for tests: the oracle's SBF build (scripts/build-sbf.sh oracle) runs in-process with a
// settable clock, and every service that takes a Chain runs against it unchanged. It keeps every transaction it
// executes as an RPC node serves it (`transaction`, what `transactionEvents` reads), failed ones included (`submit`),
// and serves them as finalized history (ChainHistory): each its own slot, in execution order, with the chain clock as
// its block time and its inner instructions' stack heights. It also sends in steps (PreparedSends), with blockhashes
// that expire by its block height (`advanceBlocks`).

import { address, getTransactionDecoder, lamports, type Address } from "@solana/kit";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  type MessageV0,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type GetProgramAccountsFilter,
  type Signer,
  type TransactionInstruction,
} from "@solana/web3.js";
import { base58 } from "@scure/base";
import { FailedTransactionMetadata, LiteSVM, type TransactionMetadata } from "litesvm";
import type { AccountData, Chain, SendOptions } from "../chain";
import { DeadlineReached, TransactionNotLanded, transactionError } from "../errors";
import type { ChainHistory, HistoryPage, RecordedTransaction, SignatureInfo } from "../history";
import type { PreparedSends, PreparedTransaction, TransactionFate } from "../prepared";

const addr = (p: PublicKey): Address => address(p.toBase58());

/** The RPC JSON form of a LiteSVM transaction error, so errors.ts decodes both the same way. */
function errorJson(failed: FailedTransactionMetadata): unknown {
  const err = failed.err() as unknown as { index?: number; err?: () => unknown; toString(): string };
  if (typeof err === "object" && err !== null && "index" in err && typeof err.err === "function") {
    const inner = err.err() as { code?: number; toString(): string } | number;
    if (typeof inner === "object" && inner !== null && typeof inner.code === "number")
      return { InstructionError: [err.index, { Custom: inner.code }] };
    return { InstructionError: [err.index, String(inner)] };
  }
  return String(err);
}

/** An address lookup table's account data: its 56-byte meta (`LookupTableMeta`), then its addresses. */
function lookupTableData(addresses: readonly PublicKey[]): Uint8Array {
  const data = new Uint8Array(56 + 32 * addresses.length);
  const view = new DataView(data.buffer);
  view.setUint32(0, 1, true); // ProgramState::LookupTable
  view.setBigUint64(4, 0xffff_ffff_ffff_ffffn, true); // deactivation slot: never deactivated
  view.setBigUint64(12, 0n, true); // last extended slot
  data[20] = addresses.length; // last extended slot's start index: every address is active
  data[21] = 0; // no authority (frozen)
  addresses.forEach((a, i) => data.set(a.toBytes(), 56 + 32 * i));
  return data;
}

/** Blocks a blockhash stays valid for, as on a cluster. */
export const BLOCKHASH_VALID_BLOCKS = 150;

export class LiteSvmChain implements Chain, ChainHistory, PreparedSends {
  /** Every transaction this chain executed, as an RPC node would serve it (`transaction`), in execution order. */
  readonly #executed = new Map<string, { tx: RecordedTransaction; keys: Set<string>; failed: boolean }>();
  #slot = 0;
  /** Block height as this chain counts it: one block per executed transaction, plus `advanceBlocks`. */
  #height = 0;

  constructor(readonly svm: LiteSVM) {
    // Blockhash lifetimes are this chain's, as on a cluster (BLOCKHASH_VALID_BLOCKS of its block height, so a prepared
    // transaction outlives others executed meanwhile), not LiteSVM's (only its latest blockhash is valid).
    svm.withBlockhashCheck(false);
  }

  async accounts(addresses: readonly PublicKey[]): Promise<(AccountData | null)[]> {
    return addresses.map((a) => {
      const acc = this.svm.getAccount(addr(a));
      if (!acc.exists) return null;
      return {
        data: Buffer.from(acc.data),
        owner: new PublicKey(acc.programAddress),
        lamports: Number(acc.lamports),
        executable: acc.executable,
      };
    });
  }

  async accountHeads(addresses: readonly PublicKey[], length: number): Promise<(AccountData | null)[]> {
    return (await this.accounts(addresses)).map((a) => a && { ...a, data: a.data.subarray(0, length) });
  }

  async programAccounts(programId: PublicKey, filters: GetProgramAccountsFilter[]) {
    return this.svm
      .getProgramAccounts(addr(programId))
      .map((acc) => ({
        address: new PublicKey(acc.address),
        account: {
          data: Buffer.from(acc.data),
          owner: programId,
          lamports: Number(acc.lamports),
          executable: acc.executable,
        },
      }))
      .filter(({ account }) =>
        filters.every((f) => {
          if ("dataSize" in f) return account.data.length === f.dataSize;
          const want = Buffer.from(base58.decode(f.memcmp.bytes));
          return account.data.subarray(f.memcmp.offset, f.memcmp.offset + want.length).equals(want);
        }),
      );
  }

  async now(): Promise<number> {
    return Number(this.svm.getClock().unixTimestamp);
  }

  /** Sets the chain clock (unix seconds). */
  setTime(unixSecs: number): void {
    const clock = this.svm.getClock();
    clock.unixTimestamp = BigInt(unixSecs);
    this.svm.setClock(clock);
  }

  async send(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
    options: SendOptions = {},
  ): Promise<string> {
    if (options.deadline !== undefined && (await this.now()) >= options.deadline) throw new DeadlineReached(null);
    const { signature, result } = this.#execute(this.#build(instructions, signers, []), []);
    if (result instanceof FailedTransactionMetadata) throw transactionError(errorJson(result), result.meta().logs());
    return signature;
  }

  /**
   * Executes a transaction and returns its signature whether it succeeded or failed (`send` throws on failure), for
   * tests of what a transaction records. With `lookupTables` (`lookupTable`), its message loads addresses from them.
   */
  async submit(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
    lookupTables: readonly AddressLookupTableAccount[] = [],
  ): Promise<string> {
    return this.#execute(this.#build(instructions, signers, lookupTables), lookupTables).signature;
  }

  /** Block height as this chain counts it (PreparedSends' `lastValidBlockHeight` is against it). */
  get blockHeight(): number {
    return this.#height;
  }

  /**
   * Lets blocks pass without transactions (a prepared transaction's blockhash expires after BLOCKHASH_VALID_BLOCKS);
   * the latest blockhash is then a new one.
   */
  advanceBlocks(n: number): void {
    this.#height += n;
    this.svm.expireBlockhash();
  }

  /** PreparedSends: built and simulated against the current state; nothing executes. */
  async prepare(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
  ): Promise<PreparedTransaction> {
    const tx = this.#build(instructions, signers, []);
    const sim = this.svm.simulateTransaction(getTransactionDecoder().decode(tx.serialize()));
    if (sim instanceof FailedTransactionMetadata) throw transactionError(errorJson(sim), sim.meta().logs());
    return {
      signature: base58.encode(tx.signatures[0]!),
      bytes: tx.serialize(),
      lastValidBlockHeight: this.#height + BLOCKHASH_VALID_BLOCKS,
    };
  }

  /** PreparedSends: executes the bytes once, as a cluster would (a rebroadcast of executed bytes executes nothing). */
  async broadcast(tx: PreparedTransaction): Promise<void> {
    const executed = this.#executed.get(tx.signature);
    if (!executed) {
      if (this.#height > tx.lastValidBlockHeight) throw new TransactionNotLanded(tx.signature);
      this.#execute(VersionedTransaction.deserialize(tx.bytes), []);
    }
    const { tx: recorded } = this.#executed.get(tx.signature)!;
    if (recorded.meta?.err) throw transactionError(recorded.meta.err, []);
  }

  async fate(tx: Pick<PreparedTransaction, "signature" | "lastValidBlockHeight">): Promise<TransactionFate> {
    const executed = this.#executed.get(tx.signature);
    if (executed) return executed.failed ? "failed" : "confirmed";
    return this.#height > tx.lastValidBlockHeight ? "expired" : "pending";
  }

  #build(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
    lookupTables: readonly AddressLookupTableAccount[],
  ): VersionedTransaction {
    const message = new TransactionMessage({
      payerKey: signers[0].publicKey,
      recentBlockhash: this.svm.latestBlockhash(),
      instructions: [...instructions],
    }).compileToV0Message([...lookupTables]);
    const tx = new VersionedTransaction(message);
    tx.sign([...signers]);
    return tx;
  }

  /** Executes a signed transaction (one block) and records it as an RPC node would serve it. */
  #execute(
    tx: VersionedTransaction,
    lookupTables: readonly AddressLookupTableAccount[],
  ): { signature: string; result: TransactionMetadata | FailedTransactionMetadata } {
    const message = tx.message as MessageV0;
    const result = this.svm.sendTransaction(getTransactionDecoder().decode(tx.serialize()));
    // A fresh blockhash per transaction, so an identical retry is a new transaction (as on a real cluster).
    this.svm.expireBlockhash();
    this.#height += 1;
    const signature = base58.encode(tx.signatures[0]!);
    const failed = result instanceof FailedTransactionMetadata;
    const meta = failed ? result.meta() : result;
    const loadedAddresses = message.resolveAddressTableLookups([...lookupTables]);
    const recorded: RecordedTransaction = {
      signature,
      slot: ++this.#slot,
      blockTime: Number(this.svm.getClock().unixTimestamp),
      transaction: {
        message: {
          staticAccountKeys: message.staticAccountKeys,
          addressTableLookups: message.addressTableLookups,
          instructions: message.compiledInstructions.map((ix) => ({
            programIdIndex: ix.programIdIndex,
            accounts: [...ix.accountKeyIndexes],
            data: base58.encode(ix.data),
          })),
        },
      },
      meta: {
        err: failed ? errorJson(result) : null,
        // As an RPC node serves them: per outer instruction that made any, its index, then the calls in order.
        innerInstructions: meta.innerInstructions().flatMap((inner, index) =>
          inner.length === 0
            ? []
            : [
                {
                  index,
                  instructions: inner.map((x) => {
                    const ix = x.instruction();
                    return {
                      programIdIndex: ix.programIdIndex(),
                      accounts: Array.from(ix.accounts()),
                      data: base58.encode(ix.data()),
                      stackHeight: x.stackHeight(),
                    };
                  }),
                },
              ],
        ),
        loadedAddresses,
      },
    };
    const keys = new Set(
      [...message.staticAccountKeys, ...loadedAddresses.writable, ...loadedAddresses.readonly].map((k) => k.toBase58()),
    );
    this.#executed.set(signature, { tx: recorded, keys, failed });
    return { signature, result };
  }

  /** A transaction this chain executed, as `getTransaction` serves it (the input of `transactionEvents`). */
  transaction(signature: string): RecordedTransaction {
    const found = this.#executed.get(signature);
    if (!found) throw new Error(`no transaction ${signature} executed by this chain`);
    return found.tx;
  }

  /** Every signature this chain executed, oldest first. */
  signatures(): string[] {
    return [...this.#executed.keys()];
  }

  async signaturesFor(address: PublicKey, page: HistoryPage): Promise<SignatureInfo[]> {
    const key = address.toBase58();
    const newestFirst = [...this.#executed.values()].reverse().filter((x) => x.keys.has(key));
    let from = 0;
    if (page.before !== undefined) {
      const i = newestFirst.findIndex((x) => x.tx.signature === page.before);
      if (i < 0) return [];
      from = i + 1;
    }
    const out: SignatureInfo[] = [];
    for (const { tx } of newestFirst.slice(from)) {
      if (tx.signature === page.until || out.length === page.limit) break;
      out.push({ signature: tx.signature, slot: tx.slot, blockTime: tx.blockTime, failed: tx.meta?.err !== null });
    }
    return out;
  }

  async fetchTransaction(signature: string): Promise<RecordedTransaction | null> {
    return this.#executed.get(signature)?.tx ?? null;
  }

  /** An address lookup table holding `addresses`, all active, at a fresh address. */
  lookupTable(addresses: readonly PublicKey[]): AddressLookupTableAccount {
    const key = PublicKey.unique();
    const data = lookupTableData(addresses);
    this.svm.setAccount({
      address: addr(key),
      data,
      executable: false,
      lamports: lamports(this.svm.minimumBalanceForRentExemption(BigInt(data.length))),
      programAddress: addr(AddressLookupTableProgram.programId),
      space: BigInt(data.length),
    });
    return new AddressLookupTableAccount({ key, state: AddressLookupTableAccount.deserialize(data) });
  }

  async signatureLanded(signature: string): Promise<boolean> {
    const found = this.svm.getTransaction(signature as Parameters<LiteSVM["getTransaction"]>[0]);
    return found !== null && !(found instanceof FailedTransactionMetadata);
  }

  airdrop(to: PublicKey, sol: number): void {
    this.svm.airdrop(addr(to), lamports(BigInt(Math.round(sol * 1e9))));
  }
}
