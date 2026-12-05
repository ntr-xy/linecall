// A Chain over LiteSVM, for tests: the oracle's SBF build (scripts/build-sbf.sh oracle) runs in-process with a
// settable clock, and every service that takes a Chain runs against it unchanged. It keeps every transaction it
// executes as an RPC node serves it (`transaction`, what `transactionEvents` reads), failed ones included (`submit`).

import { address, getTransactionDecoder, lamports, type Address } from "@solana/kit";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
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
import { DeadlineReached, transactionError } from "../errors";
import type { FetchedTransaction } from "../events";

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

export class LiteSvmChain implements Chain {
  /** Every transaction this chain executed, as an RPC node would serve it (`transaction`). */
  readonly #executed = new Map<string, FetchedTransaction>();

  constructor(readonly svm: LiteSVM) {}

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
    const { signature, result } = this.#execute(instructions, signers, []);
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
    return this.#execute(instructions, signers, lookupTables).signature;
  }

  #execute(
    instructions: readonly TransactionInstruction[],
    signers: readonly [Signer, ...Signer[]],
    lookupTables: readonly AddressLookupTableAccount[],
  ): { signature: string; result: TransactionMetadata | FailedTransactionMetadata } {
    const message = new TransactionMessage({
      payerKey: signers[0].publicKey,
      recentBlockhash: this.svm.latestBlockhash(),
      instructions: [...instructions],
    }).compileToV0Message([...lookupTables]);
    const tx = new VersionedTransaction(message);
    tx.sign([...signers]);
    const result = this.svm.sendTransaction(getTransactionDecoder().decode(tx.serialize()));
    // A fresh blockhash per transaction, so an identical retry is a new transaction (as on a real cluster).
    this.svm.expireBlockhash();
    const signature = base58.encode(tx.signatures[0]!);
    const failed = result instanceof FailedTransactionMetadata;
    const meta = failed ? result.meta() : result;
    const fetched: FetchedTransaction = {
      transaction: { message },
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
                    };
                  }),
                },
              ],
        ),
        loadedAddresses: message.resolveAddressTableLookups([...lookupTables]),
      },
    };
    this.#executed.set(signature, fetched);
    return { signature, result };
  }

  /** A transaction this chain executed, as `getTransaction` serves it (the input of `transactionEvents`). */
  transaction(signature: string): FetchedTransaction {
    const found = this.#executed.get(signature);
    if (!found) throw new Error(`no transaction ${signature} executed by this chain`);
    return found;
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
