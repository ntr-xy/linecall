// A Chain over LiteSVM, for tests: the oracle's SBF build (scripts/build-sbf.sh oracle) runs in-process with a
// settable clock, and every service that takes a Chain runs against it unchanged.

import { address, getTransactionDecoder, lamports, type Address } from "@solana/kit";
import {
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type GetProgramAccountsFilter,
  type Signer,
  type TransactionInstruction,
} from "@solana/web3.js";
import { base58 } from "@scure/base";
import { FailedTransactionMetadata, LiteSVM } from "litesvm";
import type { AccountData, Chain, SendOptions } from "../chain";
import { DeadlineReached, transactionError } from "../errors";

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

export class LiteSvmChain implements Chain {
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
    const tx = new VersionedTransaction(
      new TransactionMessage({
        payerKey: signers[0].publicKey,
        recentBlockhash: this.svm.latestBlockhash(),
        instructions: [...instructions],
      }).compileToV0Message(),
    );
    tx.sign([...signers]);
    const result = this.svm.sendTransaction(getTransactionDecoder().decode(tx.serialize()));
    // A fresh blockhash per transaction, so an identical retry is a new transaction (as on a real cluster).
    this.svm.expireBlockhash();
    if (result instanceof FailedTransactionMetadata) throw transactionError(errorJson(result), result.meta().logs());
    return base58.encode(tx.signatures[0]!);
  }

  /** The log messages of a transaction this chain executed successfully (for its events: `oracleEvents`). */
  logs(signature: string): string[] {
    const found = this.svm.getTransaction(signature as Parameters<LiteSVM["getTransaction"]>[0]);
    if (found === null || found instanceof FailedTransactionMetadata)
      throw new Error(`no successful transaction ${signature}`);
    return found.logs();
  }

  async signatureLanded(signature: string): Promise<boolean> {
    const found = this.svm.getTransaction(signature as Parameters<LiteSVM["getTransaction"]>[0]);
    return found !== null && !(found instanceof FailedTransactionMetadata);
  }

  airdrop(to: PublicKey, sol: number): void {
    this.svm.airdrop(addr(to), lamports(BigInt(Math.round(sol * 1e9))));
  }
}
