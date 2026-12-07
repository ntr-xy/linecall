// Program-derived addresses. Oracle seeds mirror `oracle::constants` and the helpers mirror `oracle::state`'s
// `*_address` functions; the adapter's mirror `pmamm`'s seeds. test/vectors.json is written by the Rust helpers
// themselves (packages/chain/vectors), and test/pda.test.ts checks every helper here against it.

import { u64le } from "@parallax/core";
import { PublicKey } from "@solana/web3.js";
import { i64 } from "./ints";
import { ORACLE_PROGRAM_ID, PM_AMM_PROGRAM_ID, PMAMM_PROGRAM_ID, TOKEN_METADATA_PROGRAM_ID } from "./programs";

const text = (s: string) => Buffer.from(s, "utf8");
const find = (program: PublicKey, ...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, program)[0];

/** An i64 as the 8 little-endian bytes Rust's `to_le_bytes` gives (two's complement). */
export function i64le(v: bigint | number): Uint8Array {
  return u64le(BigInt.asUintN(64, i64(v, "seed")));
}

const oracle = (...seeds: Uint8Array[]) => find(ORACLE_PROGRAM_ID, ...seeds);

/**
 * A program's event authority: Anchor's `["__event_authority"]` PDA, the only account of every event self-CPI
 * (`emit_cpi!`), which only that program can sign for. Every instruction of the oracle and the adapter takes its own
 * (`#[event_cpi]`); Anchor 1.2.2's IDL does not give its seeds, so they are spelled here, once.
 */
const eventAuthority = (program: PublicKey) => find(program, text("__event_authority"));
const ORACLE_EVENT_AUTHORITY = eventAuthority(ORACLE_PROGRAM_ID);
const PMAMM_EVENT_AUTHORITY = eventAuthority(PMAMM_PROGRAM_ID);

export const oraclePda = {
  /** The oracle's event authority (`oracle::EVENT_AUTHORITY_AND_BUMP`). */
  eventAuthority: () => ORACLE_EVENT_AUTHORITY,
  config: () => oracle(text("config")),
  pool: () => oracle(text("pool")),
  /** Token account holding stakes and feed bonds in `mint` (the config's mint). */
  stakeVault: (mint: PublicKey) => oracle(text("stake_vault"), mint.toBytes()),
  /** Token account of the reward pool in `mint`. */
  rewardVault: (mint: PublicKey) => oracle(text("reward_vault"), mint.toBytes()),
  /** Token account receiving slashed stake in `mint`. */
  treasury: (mint: PublicKey) => oracle(text("treasury"), mint.toBytes()),
  feed: (name: string) => oracle(text("feed"), text(name)),
  verifier: (authority: PublicKey) => oracle(text("verifier"), authority.toBytes()),
  /** The round for `windowStart` (unix seconds) on `feed`, whether or not it has been opened. */
  round: (feed: PublicKey, windowStart: bigint | number) => oracle(text("round"), feed.toBytes(), i64le(windowStart)),
  commit: (round: PublicKey, verifier: PublicKey) => oracle(text("commit"), round.toBytes(), verifier.toBytes()),
};

export const pmammPda = {
  /** The adapter's event authority (`pmamm::EVENT_AUTHORITY_AND_BUMP`). */
  eventAuthority: () => PMAMM_EVENT_AUTHORITY,
  /** pm-AMM `market.authority` of every adapter market; owns the creator-fee token accounts. */
  authority: () => find(PMAMM_PROGRAM_ID, text("authority")),
  /** The adapter's Market account for a pm-AMM market. */
  market: (pmAmmMarket: PublicKey) => find(PMAMM_PROGRAM_ID, text("market"), pmAmmMarket.toBytes()),
};

/** pm-AMM's own PDAs (seeds from its IDL, programs/pmamm/idls/pm_amm.json `initialize_market`). */
export const pmAmmPda = {
  market: (marketId: bigint) => find(PM_AMM_PROGRAM_ID, text("market"), u64le(marketId)),
  yesMint: (market: PublicKey) => find(PM_AMM_PROGRAM_ID, text("yes_mint"), market.toBytes()),
  noMint: (market: PublicKey) => find(PM_AMM_PROGRAM_ID, text("no_mint"), market.toBytes()),
  vault: (market: PublicKey) => find(PM_AMM_PROGRAM_ID, text("vault"), market.toBytes()),
  /** `owner`'s liquidity position in `market`. */
  lpPosition: (market: PublicKey, owner: PublicKey) =>
    find(PM_AMM_PROGRAM_ID, text("lp"), market.toBytes(), owner.toBytes()),
  /** Metaplex metadata of a mint. */
  metadata: (mint: PublicKey) =>
    find(TOKEN_METADATA_PROGRAM_ID, text("metadata"), TOKEN_METADATA_PROGRAM_ID.toBytes(), mint.toBytes()),
};
