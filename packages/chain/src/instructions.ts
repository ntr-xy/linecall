// Instruction builders for every oracle and adapter instruction. Encoding and account order come from the IDLs
// (Anchor's `methods` builder with `accountsStrict`, so a missing or misnamed account is a type error); PDAs come
// from pda.ts. Builders only build: the caller signs and sends them through a Chain.
//
// Accounts that hold vault PDAs need the config's mint: pass `Config.mint` (fetch the config once).

import { BN } from "@anchor-lang/core";
import { statusCode, type Reveal, type SourceLocator } from "@parallax/core";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  type TransactionInstruction,
} from "@solana/web3.js";
import type { ConfigParams, Tolerance } from "./accounts";
import { checkedMethods } from "./args";
import { OPEN_MARKET_COMPUTE_UNITS } from "./constants";
import { oraclePda, pmAmmPda, pmammPda } from "./pda";
import { sourceToParts } from "./source";
import {
  BPF_LOADER_UPGRADEABLE,
  COLLATERAL_MINT,
  ORACLE_PROGRAM_ID,
  oracleProgram,
  PM_AMM_PROGRAM_ID,
  PMAMM_PROGRAM_ID,
  pmammProgram,
  TOKEN_METADATA_PROGRAM_ID,
} from "./programs";

/** The value Anchor's encoder expects: bigint → BN, bytes → number[], recursively. */
function arg(v: unknown): any {
  if (typeof v === "bigint") return new BN(v.toString());
  if (v instanceof Uint8Array) return Array.from(v);
  if (v === null || typeof v !== "object" || v instanceof PublicKey) return v;
  if (Array.isArray(v)) return v.map(arg);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, arg(x)]));
}

function bytes32(b: Uint8Array, what: string): number[] {
  if (b.length !== 32) throw new Error(`${what} must be 32 bytes, got ${b.length}`);
  return Array.from(b);
}

const m = checkedMethods(oracleProgram);
const config = () => oraclePda.config();
/** The accounts `#[event_cpi]` gives every oracle instruction: its event authority and the oracle itself. */
const ORACLE_EVENT_ACCOUNTS = { eventAuthority: oraclePda.eventAuthority(), program: ORACLE_PROGRAM_ID };

// ---------------------------------------------------------------------------------------------------------------------
// Oracle: config authority

export const oracleIx = {
  /** Creates the config, the reward pool and the three vaults. Only the program's upgrade authority. */
  initConfig: (a: { authority: PublicKey; mint: PublicKey; params: ConfigParams }): Promise<TransactionInstruction> =>
    m
      .initConfig(arg(a.params))
      .accountsStrict({
        authority: a.authority,
        oracleProgram: ORACLE_PROGRAM_ID,
        programData: PublicKey.findProgramAddressSync([ORACLE_PROGRAM_ID.toBytes()], BPF_LOADER_UPGRADEABLE)[0],
        config: config(),
        pool: oraclePda.pool(),
        mint: a.mint,
        stakeVault: oraclePda.stakeVault(a.mint),
        rewardVault: oraclePda.rewardVault(a.mint),
        treasury: oraclePda.treasury(a.mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  updateConfig: (a: { authority: PublicKey; params: ConfigParams }) =>
    m
      .updateConfig(arg(a.params))
      .accountsStrict({ authority: a.authority, config: config(), ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  proposeAuthority: (a: { authority: PublicKey; newAuthority: PublicKey | null }) =>
    m
      .proposeAuthority(a.newAuthority)
      .accountsStrict({ authority: a.authority, config: config(), ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  acceptAuthority: (a: { newAuthority: PublicKey }) =>
    m
      .acceptAuthority()
      .accountsStrict({ newAuthority: a.newAuthority, config: config(), ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  withdrawTreasury: (a: { authority: PublicKey; mint: PublicKey; destination: PublicKey; amount: bigint }) =>
    m
      .withdrawTreasury(arg(a.amount))
      .accountsStrict({
        authority: a.authority,
        config: config(),
        treasury: oraclePda.treasury(a.mint),
        destination: a.destination,
        tokenProgram: TOKEN_PROGRAM_ID,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  approveVerifier: (a: { authority: PublicKey; verifier: PublicKey }) =>
    m
      .approveVerifier()
      .accountsStrict({ authority: a.authority, config: config(), verifier: a.verifier, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  revokeVerifier: (a: { authority: PublicKey; verifier: PublicKey }) =>
    m
      .revokeVerifier()
      .accountsStrict({ authority: a.authority, config: config(), verifier: a.verifier, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  updateFeedTerms: (a: { authority: PublicKey; feed: PublicKey; quorum: number; tolerance: Tolerance }) =>
    m
      .updateFeedTerms(a.quorum, arg(a.tolerance))
      .accountsStrict({ authority: a.authority, config: config(), feed: a.feed, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  setFeedRewarded: (a: { authority: PublicKey; feed: PublicKey; rewarded: boolean }) =>
    m
      .setFeedRewarded(a.rewarded)
      .accountsStrict({ authority: a.authority, config: config(), feed: a.feed, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  // -------------------------------------------------------------------------------------------------------------------
  // Feeds

  /**
   * `feed` is derived from `name`. `creatorToken` holds the config mint and pays the bond. `hours`: the operating
   * hours, a non-zero mask of UTC hours (bit h for windows starting in hour h; ALL_HOURS if the cadence is above an
   * hour). `source`: the stream verifiers read. `sourceOperator`: the key that may change it (`setFeedSource`),
   * appointed by the creator (who may name itself).
   */
  registerFeed: (a: {
    creator: PublicKey;
    mint: PublicKey;
    creatorToken: PublicKey;
    name: string;
    tag: string;
    specHash: Uint8Array;
    specUri: string;
    cadenceSecs: number;
    offsetSecs: number;
    hours: number;
    source: SourceLocator;
    sourceOperator: PublicKey;
  }) =>
    m
      .registerFeed(
        a.name,
        a.tag,
        bytes32(a.specHash, "spec hash"),
        a.specUri,
        a.cadenceSecs,
        a.offsetSecs,
        a.hours,
        arg(sourceToParts(a.source)),
        a.sourceOperator,
      )
      .accountsStrict({
        creator: a.creator,
        config: config(),
        feed: oraclePda.feed(a.name),
        creatorToken: a.creatorToken,
        stakeVault: oraclePda.stakeVault(a.mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  /**
   * Retires the feed. Signed by its custodian (`Feed::custodian`): the creator, or the config authority once the feed
   * is rewarded. `destination` is a token account of the feed's creator (the bond goes back to the creator).
   */
  retireFeed: (a: { authority: PublicKey; mint: PublicKey; feed: PublicKey; destination: PublicKey }) =>
    m
      .retireFeed()
      .accountsStrict({
        config: config(),
        feed: a.feed,
        destination: a.destination,
        stakeVault: oraclePda.stakeVault(a.mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        authority: a.authority,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  /** Signed by the feed's custodian: its creator, or the config authority once the feed is rewarded. */
  updateFeedSpec: (a: { authority: PublicKey; feed: PublicKey; specHash: Uint8Array; specUri: string }) =>
    m
      .updateFeedSpec(bytes32(a.specHash, "spec hash"), a.specUri)
      .accountsStrict({ config: config(), feed: a.feed, authority: a.authority, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  setFeedSpecUri: (a: { creator: PublicKey; feed: PublicKey; specUri: string }) =>
    m
      .setFeedSpecUri(a.specUri)
      .accountsStrict({ creator: a.creator, feed: a.feed, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  /**
   * Sets an active feed's operating hours and starts a new stats epoch (its history and failure rate start over).
   * Signed by the feed's custodian.
   */
  setFeedHours: (a: { authority: PublicKey; feed: PublicKey; hours: number }) =>
    m
      .setFeedHours(a.hours)
      .accountsStrict({ config: config(), feed: a.feed, authority: a.authority, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  /** Names the key that may change the feed's source. Signed by the feed's custodian, who becomes its appointer. */
  setFeedSourceOperator: (a: { authority: PublicKey; feed: PublicKey; operator: PublicKey }) =>
    m
      .setFeedSourceOperator(a.operator)
      .accountsStrict({ config: config(), feed: a.feed, authority: a.authority, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  /**
   * Points an active feed at a new stream. Signed by its source operator, while the custodian is who appointed it.
   * Rounds already open keep their source until `syncRoundSource`.
   */
  setFeedSource: (a: { operator: PublicKey; feed: PublicKey; source: SourceLocator }) =>
    m
      .setFeedSource(arg(sourceToParts(a.source)))
      .accountsStrict({ config: config(), feed: a.feed, operator: a.operator, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  // -------------------------------------------------------------------------------------------------------------------
  // Verifiers

  /** The Verifier account is derived from `authority`. `authorityToken` holds the config mint and pays the stake. */
  registerVerifier: (a: {
    authority: PublicKey;
    mint: PublicKey;
    authorityToken: PublicKey;
    operator: PublicKey;
    stake: bigint;
  }) =>
    m
      .registerVerifier(a.operator, arg(a.stake))
      .accountsStrict({
        authority: a.authority,
        config: config(),
        verifier: oraclePda.verifier(a.authority),
        authorityToken: a.authorityToken,
        stakeVault: oraclePda.stakeVault(a.mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  addStake: (a: { authority: PublicKey; mint: PublicKey; authorityToken: PublicKey; amount: bigint }) =>
    m
      .addStake(arg(a.amount))
      .accountsStrict({
        authority: a.authority,
        config: config(),
        verifier: oraclePda.verifier(a.authority),
        authorityToken: a.authorityToken,
        stakeVault: oraclePda.stakeVault(a.mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  withdrawStake: (a: { authority: PublicKey; mint: PublicKey; authorityToken: PublicKey; amount: bigint }) =>
    m
      .withdrawStake(arg(a.amount))
      .accountsStrict({
        authority: a.authority,
        config: config(),
        verifier: oraclePda.verifier(a.authority),
        authorityToken: a.authorityToken,
        stakeVault: oraclePda.stakeVault(a.mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  setOperator: (a: { authority: PublicKey; operator: PublicKey }) =>
    m
      .setOperator(a.operator)
      .accountsStrict({ authority: a.authority, verifier: oraclePda.verifier(a.authority), ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  // -------------------------------------------------------------------------------------------------------------------
  // Rounds

  /** The Round account is derived from `feed` and `windowStart`. */
  openRound: (a: { payer: PublicKey; feed: PublicKey; windowStart: bigint }) =>
    m
      .openRound(arg(a.windowStart))
      .accountsStrict({
        payer: a.payer,
        config: config(),
        feed: a.feed,
        round: oraclePda.round(a.feed, a.windowStart),
        systemProgram: SystemProgram.programId,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  /**
   * Copies the feed's source onto its round at `windowStart` (derived from `feed` and `windowStart`): one opened
   * before the feed's source last changed, still pending, its window not started, of the feed's current spec
   * (`roundAwaitsSync`). Permissionless. Up to SYNC_ROUNDS_PER_TX of one feed's fit a transaction.
   */
  syncRoundSource: (a: { feed: PublicKey; windowStart: bigint }) =>
    m
      .syncRoundSource()
      .accountsStrict({ feed: a.feed, round: oraclePda.round(a.feed, a.windowStart), ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  /** `commitment` from @parallax/core's `commitment({ round, verifier, reveal, salt })`. Signed by the operator. */
  commit: (a: { operator: PublicKey; verifier: PublicKey; round: PublicKey; commitment: Uint8Array }) =>
    m
      .commit(bytes32(a.commitment, "commitment"))
      .accountsStrict({
        operator: a.operator,
        config: config(),
        verifier: a.verifier,
        round: a.round,
        commit: oraclePda.commit(a.round, a.verifier),
        systemProgram: SystemProgram.programId,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  /** Opens the commitment made with this `reveal` and `salt`. Signed by the operator. */
  reveal: (a: { operator: PublicKey; verifier: PublicKey; round: PublicKey; reveal: Reveal; salt: Uint8Array }) =>
    m
      .reveal(
        arg(a.reveal.value),
        Array.from(a.reveal.evidenceRoot),
        statusCode(a.reveal.status),
        bytes32(a.salt, "salt"),
      )
      .accountsStrict({
        operator: a.operator,
        verifier: a.verifier,
        round: a.round,
        commit: oraclePda.commit(a.round, a.verifier),
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  /**
   * Settles the round. `revealedCommits`: every revealed Commit account of the round, in any order (they are passed
   * in the strictly ascending address order the program requires).
   */
  finalize: (a: { mint: PublicKey; feed: PublicKey; round: PublicKey; revealedCommits: readonly PublicKey[] }) =>
    m
      .finalize()
      .accountsStrict({
        config: config(),
        pool: oraclePda.pool(),
        rewardVault: oraclePda.rewardVault(a.mint),
        feed: a.feed,
        round: a.round,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .remainingAccounts(ascending(a.revealedCommits).map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })))
      .instruction(),

  /** Settles one commit of a settled round and returns its rent to `payer` (the Commit's payer). */
  closeCommit: (a: { mint: PublicKey; round: PublicKey; verifier: PublicKey; payer: PublicKey }) =>
    m
      .closeCommit()
      .accountsStrict({
        config: config(),
        round: a.round,
        verifier: a.verifier,
        commit: oraclePda.commit(a.round, a.verifier),
        payer: a.payer,
        stakeVault: oraclePda.stakeVault(a.mint),
        treasury: oraclePda.treasury(a.mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  /** Closes a settled round whose commits are all closed, after retention; rent to `payer` (the Round's payer). */
  closeRound: (a: { round: PublicKey; payer: PublicKey }) =>
    m
      .closeRound()
      .accountsStrict({ round: a.round, payer: a.payer, ...ORACLE_EVENT_ACCOUNTS })
      .instruction(),

  // -------------------------------------------------------------------------------------------------------------------
  // Rewards

  depositRewards: (a: { depositor: PublicKey; mint: PublicKey; depositorToken: PublicKey; amount: bigint }) =>
    m
      .depositRewards(arg(a.amount))
      .accountsStrict({
        depositor: a.depositor,
        config: config(),
        depositorToken: a.depositorToken,
        rewardVault: oraclePda.rewardVault(a.mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),

  claimRewards: (a: { authority: PublicKey; mint: PublicKey; destination: PublicKey }) =>
    m
      .claimRewards()
      .accountsStrict({
        authority: a.authority,
        config: config(),
        pool: oraclePda.pool(),
        verifier: oraclePda.verifier(a.authority),
        rewardVault: oraclePda.rewardVault(a.mint),
        destination: a.destination,
        tokenProgram: TOKEN_PROGRAM_ID,
        ...ORACLE_EVENT_ACCOUNTS,
      })
      .instruction(),
};

/**
 * `syncRoundSource` instructions of one feed per transaction: they share the feed, the oracle and its event authority,
 * and each round adds its address and a 4-account instruction (~47 bytes), so 16 fit a 1232-byte transaction with
 * room to spare (operators/keeper/test/sync.test.ts sends a full batch). A feed has at most max_open_lead_secs /
 * cadence rounds to sync.
 */
export const SYNC_ROUNDS_PER_TX = 16;

/**
 * The windows of one feed's rounds to sync, as transactions in sending order (earliest window first). A transaction is
 * due by its earliest window (a round syncs only before its window starts), and one round whose window has started
 * by the time it lands reverts the whole transaction: so each window starting before `aloneBefore` (chain time; the
 * caller's next chance to send plus a margin) goes in a transaction of its own, and the rest go
 * `SYNC_ROUNDS_PER_TX` per transaction.
 */
export function syncBatches(windowStarts: readonly bigint[], aloneBefore: bigint): bigint[][] {
  const sorted = [...windowStarts].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const soon = sorted.filter((w) => w < aloneBefore);
  const later = sorted.filter((w) => w >= aloneBefore);
  const batches = soon.map((w) => [w]);
  for (let i = 0; i < later.length; i += SYNC_ROUNDS_PER_TX) batches.push(later.slice(i, i + SYNC_ROUNDS_PER_TX));
  return batches;
}

/** Strictly ascending by address bytes (Rust's `Pubkey` order), refusing duplicates. */
export function ascending(addresses: readonly PublicKey[]): PublicKey[] {
  const sorted = [...addresses].sort((x, y) => Buffer.compare(x.toBuffer(), y.toBuffer()));
  sorted.forEach((p, i) => {
    if (i > 0 && p.equals(sorted[i - 1]!)) throw new Error(`duplicate account ${p.toBase58()}`);
  });
  return sorted;
}

// ---------------------------------------------------------------------------------------------------------------------
// pm-AMM adapter

const pm = checkedMethods(pmammProgram);
/** The accounts `#[event_cpi]` gives every adapter instruction: its event authority and the adapter itself. */
const PMAMM_EVENT_ACCOUNTS = { eventAuthority: pmammPda.eventAuthority(), program: PMAMM_PROGRAM_ID };

export const pmammIx = {
  /**
   * Opens the market "value > `threshold`" on the feed's `round` (pending, before its window), with the adapter PDA as
   * its pm-AMM authority. `marketId` is pm-AMM's market seed (caller-chosen); the pm-AMM market, its mints, vault and
   * metadata are derived from it. `payer` pays the Market account and fronts pm-AMM's rent through the PDA.
   */
  openMarket: (a: { payer: PublicKey; feed: PublicKey; round: PublicKey; marketId: bigint; threshold: bigint }) => {
    const market = pmAmmPda.market(a.marketId);
    const yesMint = pmAmmPda.yesMint(market);
    const noMint = pmAmmPda.noMint(market);
    return pm
      .openMarket(arg(a.marketId), arg(a.threshold))
      .accountsStrict({
        payer: a.payer,
        authority: pmammPda.authority(),
        feed: a.feed,
        round: a.round,
        market: pmammPda.market(market),
        pmAmmMarket: market,
        collateralMint: COLLATERAL_MINT,
        yesMint,
        noMint,
        vault: pmAmmPda.vault(market),
        yesMetadata: pmAmmPda.metadata(yesMint),
        noMetadata: pmAmmPda.metadata(noMint),
        tokenMetadataProgram: TOKEN_METADATA_PROGRAM_ID,
        pmAmmProgram: PM_AMM_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        tokenProgram: TOKEN_PROGRAM_ID,
        rent: SYSVAR_RENT_PUBKEY,
        ...PMAMM_EVENT_ACCOUNTS,
      })
      .instruction();
  },

  /**
   * Settles an adapter market from the round it follows now (`Market.windowStart` on `Market.feed`), or moves it to
   * the feed's next window. Permissionless.
   */
  resolve: (a: { market: PublicKey; pmAmmMarket: PublicKey; feed: PublicKey; windowStart: bigint }) =>
    pm
      .resolve()
      .accountsStrict({
        market: a.market,
        feed: a.feed,
        round: oraclePda.round(a.feed, a.windowStart),
        authority: pmammPda.authority(),
        pmAmmMarket: a.pmAmmMarket,
        pmAmmProgram: PM_AMM_PROGRAM_ID,
        ...PMAMM_EVENT_ACCOUNTS,
      })
      .instruction(),

  /**
   * Moves every creator fee in `feeAccount` (a collateral account the adapter PDA owns) to the oracle's reward vault,
   * the only destination the adapter accepts. Permissionless.
   */
  sweepFees: (a: { feeAccount: PublicKey }) =>
    pm
      .sweepFees()
      .accountsStrict({
        authority: pmammPda.authority(),
        feeAccount: a.feeAccount,
        destination: oraclePda.rewardVault(COLLATERAL_MINT),
        tokenProgram: TOKEN_PROGRAM_ID,
        ...PMAMM_EVENT_ACCOUNTS,
      })
      .instruction(),
};

/**
 * The instructions of a transaction that opens a market (`pmammIx.openMarket`): a compute-unit limit of exactly
 * OPEN_MARKET_COMPUTE_UNITS, then `open_market`. The limit is measured for a transaction of these two only, so send
 * them as their own transaction: anything added to it (seeding liquidity, say) spends compute the limit does not
 * cover.
 */
export async function openMarketTransaction(
  a: Parameters<typeof pmammIx.openMarket>[0],
): Promise<TransactionInstruction[]> {
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: OPEN_MARKET_COMPUTE_UNITS }), await pmammIx.openMarket(a)];
}
