// A small Parallax on LiteSVM for the API's tests: the oracle and adapter builds with the pinned pm-AMM and Metaplex
// binaries, a rewarded feed with history, three approved verifiers, and helpers that drive rounds and markets through
// @parallax/chain's builders. RecordingHistory serves every transaction the world sends as an RPC node's finalized
// history would (signatures per address, newest first; transactions with their inner instructions' stack heights).

import { commitment, Reveal } from "@parallax/core";
import {
  COLLATERAL_MINT,
  commitsOfRound,
  fetchOracleAccount,
  fetchPmammAccount,
  openMarketTransaction,
  oracleIx,
  outcomeTokenAccounts,
  pmAmmIx,
  pmAmmPda,
  pmAmmProgram,
  pmammIx,
  pmammPda,
} from "@parallax/chain";
import { LiteSvmChain, OracleEnv, T0 } from "@parallax/chain/testing";
import { BN } from "@anchor-lang/core";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  type MessageV0,
  type Signer,
  type TransactionInstruction,
} from "@solana/web3.js";
import { base58 } from "@scure/base";
import { FailedTransactionMetadata, type TransactionMetadata } from "litesvm";
import type { History, IndexedTransaction, SignatureInfo } from "../src/history";

export const USDC = 1_000_000n;
export const FEED_NAME = "tokyo-yasukuni";
export const SPEC_HASH = new Uint8Array(32).fill(0xb7);
export const ROOT = new Uint8Array(32).fill(0x0c);
/** Windows on the feed's 600 s cadence (offset 0). */
export const window = (k: number) => T0 + 600 * k;
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n];

/**
 * pm-AMM's protocol DAO, whose collateral account takes half of every swap fee (pm-AMM SDK 0.2.0 `PROTOCOL_DAO`,
 * sparkfun-labs/pm-amm @ d5b407b; the program checks it). Spelled here only until @parallax/chain exports it with a
 * swap builder (requested).
 */
export const PM_AMM_PROTOCOL_DAO = new PublicKey("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

export type SwapDirection = "usdcToYes" | "usdcToNo" | "yesToUsdc" | "noToUsdc" | "yesToNo" | "noToYes";

/** A pm-AMM swap of `signer`'s own token accounts (built from pm-AMM's vendored IDL). */
export function swapIx(a: {
  signer: PublicKey;
  pmAmmMarket: PublicKey;
  direction: SwapDirection;
  amountIn: bigint;
  minOutput?: bigint;
}): Promise<TransactionInstruction> {
  const t = outcomeTokenAccounts(a.pmAmmMarket, a.signer);
  return pmAmmProgram.methods.swap!(
    { [a.direction]: {} },
    new BN(a.amountIn.toString()),
    new BN((a.minOutput ?? 1n).toString()),
  )
    .accountsStrict({
      signer: a.signer,
      market: a.pmAmmMarket,
      collateralMint: COLLATERAL_MINT,
      yesMint: t.yesMint,
      noMint: t.noMint,
      vault: pmAmmPda.vault(a.pmAmmMarket),
      userCollateral: getAssociatedTokenAddressSync(COLLATERAL_MINT, a.signer),
      userYes: t.userYes,
      userNo: t.userNo,
      daoUsdc: getAssociatedTokenAddressSync(COLLATERAL_MINT, PM_AMM_PROTOCOL_DAO, true),
      creatorUsdc: getAssociatedTokenAddressSync(COLLATERAL_MINT, pmammPda.authority(), true),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
}

type Recorded = {
  signature: string;
  slot: number;
  blockTime: number;
  keys: Set<string>;
  failed: boolean;
  /** Per outer instruction, its inner instructions' stack heights (LiteSVM keeps none for a failed transaction). */
  heights: (number | null)[][];
};

/**
 * Records every transaction `chain` executes from now on (through `send` and `submit`) and serves them as finalized
 * history. A failed `send` throws before its signature is known, so tests make failing transactions with `submit`.
 */
export class RecordingHistory implements History {
  readonly #recorded: Recorded[] = [];
  #slot = 1000;

  constructor(readonly chain: LiteSvmChain) {
    const send = chain.send.bind(chain);
    const submit = chain.submit.bind(chain);
    chain.send = async (ixs, signers, options) => {
      const signature = await send(ixs, signers, options);
      await this.#record(signature);
      return signature;
    };
    chain.submit = async (ixs, signers, tables) => {
      const signature = await submit(ixs, signers, tables);
      await this.#record(signature);
      return signature;
    };
  }

  async #record(signature: string) {
    const tx = this.chain.transaction(signature);
    const loaded = tx.meta?.loadedAddresses ?? { writable: [], readonly: [] };
    const keys = new Set(
      [...tx.transaction.message.staticAccountKeys, ...loaded.writable, ...loaded.readonly].map((k) => k.toBase58()),
    );
    // Read at once: LiteSVM's own transaction history is bounded.
    const found = this.chain.svm.getTransaction(signature as Parameters<typeof this.chain.svm.getTransaction>[0]);
    const failed = tx.meta?.err !== null;
    if (found === null && !failed) throw new Error(`LiteSVM has no ${signature}`);
    const meta: TransactionMetadata | null =
      found === null ? null : found instanceof FailedTransactionMetadata ? found.meta() : found;
    const heights = meta?.innerInstructions().map((list) => list.map((x) => x.stackHeight())) ?? [];
    this.#slot += 1;
    this.#recorded.push({ signature, slot: this.#slot, blockTime: await this.chain.now(), keys, failed, heights });
  }

  /** Every recorded signature, oldest first. */
  all(): string[] {
    return this.#recorded.map((r) => r.signature);
  }

  async signatures(
    address: PublicKey,
    o: { before?: string; until?: string; limit: number },
  ): Promise<SignatureInfo[]> {
    const key = address.toBase58();
    const newestFirst = [...this.#recorded].reverse().filter((r) => r.keys.has(key));
    let from = 0;
    if (o.before !== undefined) {
      const i = newestFirst.findIndex((r) => r.signature === o.before);
      if (i < 0) return [];
      from = i + 1;
    }
    const out: SignatureInfo[] = [];
    for (const r of newestFirst.slice(from)) {
      if (r.signature === o.until || out.length === o.limit) break;
      out.push({ signature: r.signature, slot: r.slot, failed: r.failed });
    }
    return out;
  }

  async transaction(signature: string): Promise<IndexedTransaction | null> {
    const r = this.#recorded.find((x) => x.signature === signature);
    if (!r) return null;
    const fetched = this.chain.transaction(signature);
    const message = fetched.transaction.message as unknown as MessageV0;
    const heights = r.heights;
    return {
      signature,
      slot: r.slot,
      blockTime: r.blockTime,
      transaction: {
        message: {
          staticAccountKeys: message.staticAccountKeys,
          addressTableLookups: message.addressTableLookups,
          instructions: message.compiledInstructions.map((ix) => ({
            programIdIndex: ix.programIdIndex,
            accounts: ix.accountKeyIndexes,
            data: base58.encode(ix.data),
          })),
        },
      },
      meta: fetched.meta && {
        ...fetched.meta,
        innerInstructions: (fetched.meta.innerInstructions ?? []).map((inner) => ({
          index: inner.index,
          instructions: inner.instructions.map((x, i) => ({ ...x, stackHeight: heights[inner.index]?.[i] ?? null })),
        })),
      },
    };
  }
}

export type World = Awaited<ReturnType<typeof world>>;

export async function world() {
  const env = await OracleEnv.create({ markets: true });
  const { chain, admin } = env;
  const history = new RecordingHistory(chain);
  const feed = await env.registerFeed({ name: FEED_NAME, tag: "yasukuni", specHash: SPEC_HASH });
  await env.setFeedRewarded(feed);
  await env.recordHistory(feed, HISTORY);
  const verifiers = [await env.addVerifier(), await env.addVerifier(), await env.addVerifier()];
  await env.fund(admin.publicKey, 10_000n * USDC);
  // The swap fee's two collateral accounts must exist.
  await chain.send(
    [PM_AMM_PROTOCOL_DAO, pmammPda.authority()].map((owner) =>
      createAssociatedTokenAccountIdempotentInstruction(
        admin.publicKey,
        getAssociatedTokenAddressSync(COLLATERAL_MINT, owner, true),
        owner,
        COLLATERAL_MINT,
      ),
    ),
    [admin],
  );

  const round = (windowStart: number) => env.openRound(feed, windowStart);
  const roundAccount = async (address: PublicKey) => (await fetchOracleAccount(chain, "round", address))!;
  const SALT = new Uint8Array(32).fill(7);

  async function commit(address: PublicKey, i: number, reveal: Reveal) {
    const { authority, verifier } = verifiers[i]!;
    const c = commitment({ round: address.toBytes(), verifier: verifier.toBytes(), reveal, salt: SALT });
    return oracleIx.commit({ operator: authority.publicKey, verifier, round: address, commitment: c });
  }

  async function reveal(address: PublicKey, i: number, reveal: Reveal) {
    const { authority, verifier } = verifiers[i]!;
    return oracleIx.reveal({ operator: authority.publicKey, verifier, round: address, reveal, salt: SALT });
  }

  async function finalizeIx(address: PublicKey) {
    const revealedCommits = (await commitsOfRound(chain, address)).map((c) => c.address);
    return oracleIx.finalize({ mint: env.mint, feed, round: address, revealedCommits });
  }

  /** Commits and reveals `value` for every verifier (`null`: none commits), leaving the clock at the reveal end. */
  async function commitAndReveal(address: PublicKey, value: bigint | null) {
    const r = await roundAccount(address);
    chain.setTime(Number(r.commitStart));
    if (value !== null)
      for (const [i, v] of verifiers.entries())
        await chain.send([await commit(address, i, Reveal.of(value, ROOT, "ok"))], [v.authority]);
    chain.setTime(Number(r.commitEnd));
    if (value !== null)
      for (const [i, v] of verifiers.entries())
        await chain.send([await reveal(address, i, Reveal.of(value, ROOT, "ok"))], [v.authority]);
    chain.setTime(Number(r.revealEnd));
  }

  /** commitAndReveal, then finalize. */
  async function settle(address: PublicKey, value: bigint | null) {
    await commitAndReveal(address, value);
    return chain.send([await finalizeIx(address)], [admin]);
  }

  /** Opens the market "value > threshold" on the round and seeds it with the admin's liquidity. */
  async function market(roundAddress: PublicKey, marketId: bigint, threshold: bigint) {
    const pmAmmMarket = pmAmmPda.market(marketId);
    await chain.send(
      await openMarketTransaction({ payer: admin.publicKey, feed, round: roundAddress, marketId, threshold }),
      [admin],
    );
    await chain.send(
      [
        ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
        await pmAmmIx.depositLiquidity({ signer: admin.publicKey, pmAmmMarket, amount: 100n * USDC }),
      ],
      [admin],
    );
    return { pmAmmMarket, market: pmammPda.market(pmAmmMarket) };
  }

  /** A funded trader with token accounts for these markets' outcomes. */
  async function trader(pmAmmMarkets: readonly PublicKey[], collateral = 20n * USDC) {
    const kp = Keypair.generate();
    chain.airdrop(kp.publicKey, 1);
    await env.fund(kp.publicKey, collateral);
    const atas = pmAmmMarkets.flatMap((m) => {
      const { yesMint, noMint, userYes, userNo } = outcomeTokenAccounts(m, kp.publicKey);
      return [
        createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, userYes, kp.publicKey, yesMint),
        createAssociatedTokenAccountIdempotentInstruction(kp.publicKey, userNo, kp.publicKey, noMint),
      ];
    });
    await chain.send(atas, [kp]);
    return kp;
  }

  const send = (ixs: TransactionInstruction[], signers: [Signer, ...Signer[]]) =>
    chain.send([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ixs], signers);

  const swap = async (kp: Keypair, pmAmmMarket: PublicKey, direction: SwapDirection, amountIn: bigint) =>
    send([await swapIx({ signer: kp.publicKey, pmAmmMarket, direction, amountIn })], [kp]);

  async function resolve(m: { market: PublicKey; pmAmmMarket: PublicKey }) {
    const a = (await fetchPmammAccount(chain, "market", m.market))!;
    return chain.send(
      [await pmammIx.resolve({ market: m.market, pmAmmMarket: m.pmAmmMarket, feed, windowStart: a.windowStart })],
      [admin],
    );
  }

  const claim = async (kp: Keypair, pmAmmMarket: PublicKey) =>
    chain.send([await pmAmmIx.claimWinnings({ signer: kp.publicKey, pmAmmMarket })], [kp]);

  return {
    env,
    chain,
    history,
    admin,
    feed,
    verifiers,
    round,
    roundAccount,
    commit,
    reveal,
    finalizeIx,
    commitAndReveal,
    settle,
    market,
    trader,
    send,
    swap,
    resolve,
    claim,
  };
}

export { Reveal, T0 };
