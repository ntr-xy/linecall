// Per-instruction attribution on hand-built transactions: a pm-AMM swap invoked by CPI from another program counts
// only its own subtree (by stack height), not a sibling the caller made after it; without stack heights it cannot be
// told apart and halts; pm-AMM on another market is ignored; an instruction on ours that moves tokens outside the
// recorded kinds halts, one that moves none (the permissionless suggest_l_zero) is ignored. Only the IDL's declared
// slots are read: our market appended as a remaining account names nothing; an instruction not on our market halts only
// if its own subtree's token instructions name our market's vault, mints or the market as authority.

import { BN } from "@anchor-lang/core";
import {
  pmAmmPda,
  pmAmmProgram,
  PM_AMM_PROGRAM_ID,
  TOKEN_METADATA_PROGRAM_ID,
  type RecordedInnerInstruction,
  type RecordedTransaction,
} from "@parallax/chain";
import { createMintToInstruction, createTransferInstruction } from "@solana/spl-token";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { base58 } from "@scure/base";
import { describe, expect, test } from "bun:test";
import { AttributionError, ourMarketsOf, pmAmmFlows } from "../src/attribution";
import { swapIx } from "./world";

const OURS = pmAmmPda.market(11n);
const FOREIGN = pmAmmPda.market(999n);
const WRAPPER = Keypair.generate().publicKey; // a program that CPIs pm-AMM
const ours = ourMarketsOf([OURS.toBase58()]);

/**
 * A successful transaction: top-level `outer` instructions, and under the first one `inner` instructions with stack
 * heights (null: not recorded).
 */
function transaction(
  outer: TransactionInstruction[],
  inner: { ix: TransactionInstruction; height: number | null }[],
): RecordedTransaction {
  const keys: PublicKey[] = [];
  const index = (k: PublicKey) => {
    let i = keys.findIndex((x) => x.equals(k));
    if (i < 0) i = keys.push(k) - 1;
    return i;
  };
  const compile = (ix: TransactionInstruction) => ({
    programIdIndex: index(ix.programId),
    accounts: ix.keys.map((k) => index(k.pubkey)),
    data: base58.encode(ix.data),
  });
  const instructions = outer.map(compile);
  const innerInstructions: RecordedInnerInstruction[] = inner.map(({ ix, height }) => ({
    ...compile(ix),
    stackHeight: height,
  }));
  return {
    signature: "synthetic",
    slot: 1,
    blockTime: null,
    transaction: { message: { staticAccountKeys: keys, addressTableLookups: [], instructions } },
    meta: { err: null, innerInstructions: [{ index: 0, instructions: innerInstructions }], loadedAddresses: undefined },
  };
}

const wrapper = (): TransactionInstruction =>
  ({ programId: WRAPPER, keys: [], data: Buffer.alloc(0) }) as unknown as TransactionInstruction;

describe("a pm-AMM swap invoked by CPI", async () => {
  const trader = Keypair.generate().publicKey;
  const swap = await swapIx({ signer: trader, pmAmmMarket: OURS, direction: "usdcToYes", amountIn: 1000n });
  const key = (name: string) =>
    swap.keys[
      (pmAmmProgram.idl.instructions.find((i) => i.name === "swap")!.accounts as { name: string }[]).findIndex(
        (a) => a.name === name,
      )
    ]!.pubkey;
  const [userCollateral, userYes, vault, yesMint] = ["userCollateral", "userYes", "vault", "yesMint"].map(key);
  const stranger = Keypair.generate().publicKey;
  const subtree = (height: number | null) => [
    { ix: swap, height: height === null ? null : 2 },
    { ix: createTransferInstruction(userCollateral!, vault!, trader, 1000n), height: height === null ? null : 3 },
    { ix: createMintToInstruction(yesMint!, userYes!, OURS, 1900n), height: height === null ? null : 3 },
  ];
  // After the swap returns, the wrapper itself moves 15 into the trader's collateral account.
  const sibling = (height: number | null) => ({
    ix: createTransferInstruction(stranger, userCollateral!, stranger, 15n),
    height: height === null ? null : 2,
  });

  test("counts its own subtree only", () => {
    const flows = pmAmmFlows(transaction([wrapper()], [...subtree(2), sibling(2)]), ours);
    expect(flows.map((f) => [f.instruction, f.inner, f.kind, f.trader.toBase58(), f.collateral, f.yes, f.no])).toEqual([
      [0, 0, "swap", trader.toBase58(), -1000n, 1900n, 0n],
    ]);
  });

  test("halts without stack heights", () => {
    expect(() => pmAmmFlows(transaction([wrapper()], [...subtree(null), sibling(null)]), ours)).toThrow(
      AttributionError,
    );
  });

  test("ignores pm-AMM on another market", async () => {
    const foreign = await swapIx({ signer: trader, pmAmmMarket: FOREIGN, direction: "usdcToYes", amountIn: 1000n });
    expect(pmAmmFlows(transaction([foreign], []), ours)).toEqual([]);
  });

  test("ignores a token-neutral instruction on our market, halts on one that moves tokens", async () => {
    const suggest = await pmAmmProgram.methods.suggestLZero!(new BN(1000), new BN(100))
      .accountsStrict({ market: OURS })
      .instruction();
    expect(pmAmmFlows(transaction([suggest], []), ours)).toEqual([]);
    const committer = await pmAmmProgram.methods.claimCommitter!()
      .accountsStrict({
        signer: trader,
        vault: vault!,
        market: OURS,
        commitPosition: Keypair.generate().publicKey,
        lpPosition: Keypair.generate().publicKey,
        systemProgram: TOKEN_METADATA_PROGRAM_ID,
      })
      .instruction();
    const moving = transaction(
      [committer],
      [{ ix: createTransferInstruction(vault!, userCollateral!, OURS, 5n), height: 2 }],
    );
    expect(() => pmAmmFlows(moving, ours)).toThrow(/claimCommitter, which moved tokens/);
    expect(pmAmmFlows(transaction([committer], []), ours)).toEqual([]);
  });

  test("reads only the IDL's slots: our market appended as a remaining account names nothing", async () => {
    const foreign = await swapIx({ signer: trader, pmAmmMarket: FOREIGN, direction: "usdcToYes", amountIn: 1000n });
    foreign.keys.push({ pubkey: OURS, isSigner: false, isWritable: false });
    expect(pmAmmFlows(transaction([foreign], []), ours)).toEqual([]);
    const junk = {
      programId: PM_AMM_PROGRAM_ID,
      keys: [{ pubkey: OURS, isSigner: false, isWritable: true }],
      data: Buffer.alloc(8, 0xee),
    } as unknown as TransactionInstruction;
    expect(pmAmmFlows(transaction([junk], []), ours)).toEqual([]);
  });

  test("halts when an instruction not on our market moves our market's tokens in its own subtree", async () => {
    const junk = {
      programId: PM_AMM_PROGRAM_ID,
      keys: [],
      data: Buffer.alloc(8, 0xee),
    } as unknown as TransactionInstruction;
    const fromVault = createTransferInstruction(vault!, stranger, OURS, 5n);
    expect(() => pmAmmFlows(transaction([junk], [{ ix: fromVault, height: 2 }]), ours)).toThrow(
      /not decodable.*names .*an account of one of our markets/,
    );
    const foreign = await swapIx({ signer: trader, pmAmmMarket: FOREIGN, direction: "usdcToYes", amountIn: 1000n });
    const mintOurs = createMintToInstruction(yesMint!, stranger, Keypair.generate().publicKey, 5n);
    expect(() => pmAmmFlows(transaction([foreign], [{ ix: mintOurs, height: 2 }]), ours)).toThrow(
      /\(swap\) is not on our market/,
    );
    // The same movements under a sibling that is not pm-AMM's are not pm-AMM's: nothing to attribute.
    expect(pmAmmFlows(transaction([wrapper(), foreign], [{ ix: fromVault, height: 2 }]), ours)).toEqual([]);
  });

  test("a swap on our market nested in another pm-AMM instruction is attributed there, not a halt", async () => {
    const foreign = await swapIx({ signer: trader, pmAmmMarket: FOREIGN, direction: "usdcToYes", amountIn: 1000n });
    const flows = pmAmmFlows(transaction([foreign], subtree(2)), ours);
    expect(flows.map((f) => [f.inner, f.kind, f.collateral, f.yes])).toEqual([[0, "swap", -1000n, 1900n]]);
  });
});
