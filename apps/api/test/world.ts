// A small Parallax on LiteSVM for the API's tests: the oracle and adapter builds with the pinned pm-AMM and Metaplex
// binaries, a rewarded feed with history, three approved verifiers, and helpers that drive rounds and markets through
// @parallax/chain's builders. Its LiteSvmChain is also its finalized history (ChainHistory).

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
  pmammIx,
  pmammPda,
  PM_AMM_PROTOCOL_DAO,
  type SwapDirection,
} from "@parallax/chain";
import { OracleEnv, T0 } from "@parallax/chain/testing";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ComputeBudgetProgram, Keypair, PublicKey, type Signer, type TransactionInstruction } from "@solana/web3.js";

export const USDC = 1_000_000n;
export const FEED_NAME = "tokyo-yasukuni";
export const SPEC_HASH = new Uint8Array(32).fill(0xb7);
export const ROOT = new Uint8Array(32).fill(0x0c);
/** Windows on the feed's 600 s cadence (offset 0). */
export const window = (k: number) => T0 + 600 * k;
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n];

/** A pm-AMM swap of `signer`'s own token accounts. */
export const swapIx = (a: {
  signer: PublicKey;
  pmAmmMarket: PublicKey;
  direction: SwapDirection;
  amountIn: bigint;
  minOutput?: bigint;
}) => pmAmmIx.swap({ ...a, minOutput: a.minOutput ?? 1n });

export type World = Awaited<ReturnType<typeof world>>;

export async function world() {
  const env = await OracleEnv.create({ markets: true });
  const { chain, admin } = env;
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
