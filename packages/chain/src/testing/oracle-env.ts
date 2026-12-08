// A ready oracle in LiteSVM: the program (with the test's admin as upgrade authority), a stake mint, the config,
// and helpers to fund wallets, register feeds and admit verifiers. Everything goes through @parallax/chain's own
// instruction builders and Chain, so the tests that use it also exercise them.
//
// With `markets: true` it also loads the pm-AMM adapter's build and the pinned pm-AMM and Metaplex binaries
// (programs/pmamm-tests/pins.json, materialized by scripts/fetch-programs.ts), and the config's mint is the adapter's
// collateral (COLLATERAL_MINT, written in place with the admin as its mint authority), as on devnet.

import {
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  MINT_SIZE,
  MintLayout,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { BN } from "@anchor-lang/core";
import { address, lamports } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { join } from "node:path";
import { parseSource, u64le, type SourceLocator } from "@parallax/core";
import { MIN_ROUND_RETENTION_SECS, type ConfigParams } from "../accounts";
import { fieldOffset } from "../filters";
import { oracleIx } from "../instructions";
import { oraclePda } from "../pda";
import {
  BPF_LOADER_UPGRADEABLE,
  COLLATERAL_DECIMALS,
  COLLATERAL_MINT,
  ORACLE_PROGRAM_ID,
  oracleProgram,
  PM_AMM_PROGRAM_ID,
  PMAMM_PROGRAM_ID,
  TOKEN_METADATA_PROGRAM_ID,
} from "../programs";
import { ALL_HOURS } from "../schedule";
import { LiteSvmChain } from "./litesvm";

/** Writes the collateral mint (COLLATERAL_MINT, devnet's mUSDC) in place, empty, with `authority` minting it. */
export function setCollateralMint(svm: LiteSVM, authority: PublicKey): void {
  const data = Buffer.alloc(MINT_SIZE);
  MintLayout.encode(
    {
      mintAuthorityOption: 1,
      mintAuthority: authority,
      supply: 0n,
      decimals: COLLATERAL_DECIMALS,
      isInitialized: true,
      freezeAuthorityOption: 0,
      freezeAuthority: PublicKey.default,
    },
    data,
  );
  svm.setAccount({
    address: address(COLLATERAL_MINT.toBase58()),
    data,
    executable: false,
    lamports: lamports(svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE))),
    programAddress: address(TOKEN_PROGRAM_ID.toBase58()),
    space: BigInt(MINT_SIZE),
  });
}

/** The SBF build scripts/build-sbf.sh writes (scripts/check.sh builds every program before the TS tests). */
export const ORACLE_SO = join(import.meta.dir, "../../../../target/deploy/oracle.so");
export const PMAMM_SO = join(import.meta.dir, "../../../../target/deploy/pmamm.so");
/** Pinned third-party binaries (programs/pmamm-tests/pins.json), materialized by scripts/fetch-programs.ts. */
const fixture = (name: string) => join(import.meta.dir, "../../../../programs/pmamm-tests/bin", `${name}.so`);

/** Short phases so tests move through a round in a few clock steps. */
export const TEST_PARAMS: ConfigParams = {
  minStake: 50_000_000n,
  feedBond: 10_000_000n,
  slashAmount: 5_000_000n,
  quorum: 2,
  tolerance: { abs: 2, bps: 300 },
  phases: { observeSecs: 90, commitSecs: 480, revealSecs: 120 },
  roundRetentionSecs: MIN_ROUND_RETENTION_SECS,
  maxOpenLeadSecs: 2 * 3600,
  allocationBps: 1000,
};

/** 2026-12-05T09:00:00Z. */
export const T0 = 1_796_461_200;

/** The stream test feeds watch unless told otherwise. */
export const TEST_SOURCE: SourceLocator = parseSource("youtube:ErHJBXTmm2Q");

export type TestVerifier = { authority: Keypair; verifier: PublicKey };

export class OracleEnv {
  private constructor(
    readonly svm: LiteSVM,
    readonly chain: LiteSvmChain,
    readonly admin: Keypair,
    readonly mint: PublicKey,
    readonly params: ConfigParams,
  ) {}

  /** `config: false` leaves the config uncreated (a fresh deployment); `params` are still what it would be given. */
  static async create(
    options: { params?: ConfigParams; now?: number; markets?: boolean; config?: boolean } = {},
  ): Promise<OracleEnv> {
    const svm = new LiteSVM();
    svm.addProgramFromFile(address(ORACLE_PROGRAM_ID.toBase58()), ORACLE_SO);
    const chain = new LiteSvmChain(svm);
    chain.setTime(options.now ?? T0);
    const admin = Keypair.generate();
    chain.airdrop(admin.publicKey, 100);
    setUpgradeAuthority(svm, admin.publicKey);

    let mint: PublicKey;
    if (options.markets) {
      svm.addProgramFromFile(address(PMAMM_PROGRAM_ID.toBase58()), PMAMM_SO);
      svm.addProgramFromFile(address(PM_AMM_PROGRAM_ID.toBase58()), fixture("pm_amm"));
      svm.addProgramFromFile(address(TOKEN_METADATA_PROGRAM_ID.toBase58()), fixture("mpl_token_metadata"));
      mint = COLLATERAL_MINT;
      setCollateralMint(svm, admin.publicKey);
    } else {
      const keypair = Keypair.generate();
      mint = keypair.publicKey;
      const rent = svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE));
      await chain.send(
        [
          SystemProgram.createAccount({
            fromPubkey: admin.publicKey,
            newAccountPubkey: mint,
            lamports: Number(rent),
            space: MINT_SIZE,
            programId: TOKEN_PROGRAM_ID,
          }),
          createInitializeMint2Instruction(mint, 6, admin.publicKey, null),
        ],
        [admin, keypair],
      );
    }
    const params = options.params ?? TEST_PARAMS;
    if (options.config ?? true)
      await chain.send([await oracleIx.initConfig({ authority: admin.publicKey, mint, params })], [admin]);
    return new OracleEnv(svm, chain, admin, mint, params);
  }

  /** Marks a feed rewarded (the admin is the config authority). */
  async setFeedRewarded(feed: PublicKey, rewarded = true): Promise<void> {
    await this.chain.send(
      [await oracleIx.setFeedRewarded({ authority: this.admin.publicKey, feed, rewarded })],
      [this.admin],
    );
  }

  /**
   * Gives a feed `values` (the same for every hour of the day, or per UTC hour) as finalized rounds, counted as clean
   * rounds: the history hundreds of verified rounds would leave (a fixture, as in the adapter's Rust harness). Only the
   * histogram and `cleanRounds` are rewritten, in place, each encoded by the oracle's own type coder at its offset
   * from the IDL (Anchor's whole-account encoder allocates 1000 bytes, less than a Feed).
   */
  async recordHistory(
    feed: PublicKey,
    values: readonly bigint[] | ((hour: number) => readonly bigint[]),
  ): Promise<void> {
    const account = this.svm.getAccount(address(feed.toBase58()));
    if (!account.exists) throw new Error(`no feed at ${feed.toBase58()}`);
    const raw = oracleProgram.coder.accounts.decode("feed", Buffer.from(account.data));
    const bn = (v: bigint) => new BN(v.toString());
    const big = (v: BN) => BigInt(v.toString());
    const data = Uint8Array.from(account.data);
    let at = fieldOffset("oracle", "feed", "histogram");
    let recorded = 0n;
    raw.histogram.forEach((hour: { samples: number; sum: BN; sumSq: BN }, h: number) => {
      const hourValues = typeof values === "function" ? values(h) : values;
      hour.samples += hourValues.length;
      hour.sum = bn(big(hour.sum) + hourValues.reduce((a, v) => a + v, 0n));
      hour.sumSq = bn(big(hour.sumSq) + hourValues.reduce((a, v) => a + v * v, 0n));
      recorded += BigInt(hourValues.length);
      const encoded = oracleProgram.coder.types.encode("hourStats", hour);
      data.set(encoded, at);
      at += encoded.length;
    });
    data.set(u64le(big(raw.cleanRounds) + recorded), fieldOffset("oracle", "feed", "cleanRounds"));
    this.svm.setAccount({ ...account, data });
  }

  /** Adds `count` failed rounds to a feed's `failures` (a fixture, as `recordHistory` is for clean ones). */
  async recordFailures(feed: PublicKey, count: bigint): Promise<void> {
    const account = this.svm.getAccount(address(feed.toBase58()));
    if (!account.exists) throw new Error(`no feed at ${feed.toBase58()}`);
    const raw = oracleProgram.coder.accounts.decode("feed", Buffer.from(account.data));
    const data = Uint8Array.from(account.data);
    data.set(u64le(BigInt(raw.failures.toString()) + count), fieldOffset("oracle", "feed", "failures"));
    this.svm.setAccount({ ...account, data });
  }

  /** Mints `amount` stake tokens to `owner`'s associated token account; returns that account. */
  async fund(owner: PublicKey, amount: bigint): Promise<PublicKey> {
    const ata = getAssociatedTokenAddressSync(this.mint, owner);
    await this.chain.send(
      [
        createAssociatedTokenAccountIdempotentInstruction(this.admin.publicKey, ata, owner, this.mint),
        createMintToInstruction(this.mint, ata, this.admin.publicKey, amount),
      ],
      [this.admin],
    );
    return ata;
  }

  /**
   * Registers a feed created by the admin (who posts the bond); returns its address. By default it operates every
   * hour, watches TEST_SOURCE, and its source operator is the admin.
   */
  async registerFeed(feed: {
    name: string;
    specHash: Uint8Array;
    cadenceSecs?: number;
    offsetSecs?: number;
    tag?: string;
    hours?: number;
    source?: SourceLocator;
    sourceOperator?: PublicKey;
  }): Promise<PublicKey> {
    const creatorToken = await this.fund(this.admin.publicKey, this.params.feedBond);
    await this.chain.send(
      [
        await oracleIx.registerFeed({
          creator: this.admin.publicKey,
          mint: this.mint,
          creatorToken,
          name: feed.name,
          tag: feed.tag ?? "test",
          specHash: feed.specHash,
          specUri: "specs/test.json",
          cadenceSecs: feed.cadenceSecs ?? 600,
          offsetSecs: feed.offsetSecs ?? 0,
          hours: feed.hours ?? ALL_HOURS,
          source: feed.source ?? TEST_SOURCE,
          sourceOperator: feed.sourceOperator ?? this.admin.publicKey,
        }),
      ],
      [this.admin],
    );
    return oraclePda.feed(feed.name);
  }

  /** A registered verifier, staked and (by default) approved; its operator is its authority unless `operator` is given. */
  async addVerifier(options: { stake?: bigint; approve?: boolean; operator?: PublicKey } = {}): Promise<TestVerifier> {
    const authority = Keypair.generate();
    this.chain.airdrop(authority.publicKey, 10);
    const stake = options.stake ?? this.params.minStake + 10n * this.params.slashAmount;
    const authorityToken = await this.fund(authority.publicKey, stake);
    await this.chain.send(
      [
        await oracleIx.registerVerifier({
          authority: authority.publicKey,
          mint: this.mint,
          authorityToken,
          operator: options.operator ?? authority.publicKey,
          stake,
        }),
      ],
      [authority],
    );
    const verifier = oraclePda.verifier(authority.publicKey);
    if (options.approve ?? true)
      await this.chain.send(
        [await oracleIx.approveVerifier({ authority: this.admin.publicKey, verifier })],
        [this.admin],
      );
    return { authority, verifier };
  }

  /** Opens the round of `feed` at `windowStart`; returns its address. */
  async openRound(feed: PublicKey, windowStart: number): Promise<PublicKey> {
    await this.chain.send(
      [await oracleIx.openRound({ payer: this.admin.publicKey, feed, windowStart: BigInt(windowStart) })],
      [this.admin],
    );
    return oraclePda.round(feed, windowStart);
  }
}

/**
 * Makes `authority` the program's upgrade authority, as a deploy would: init_config is restricted to it.
 * ProgramData: u32 tag 3, u64 slot, Option<Pubkey> upgrade authority (1 + 32 bytes), then the ELF.
 */
function setUpgradeAuthority(svm: LiteSVM, authority: PublicKey) {
  const programData = PublicKey.findProgramAddressSync([ORACLE_PROGRAM_ID.toBytes()], BPF_LOADER_UPGRADEABLE)[0];
  const account = svm.getAccount(address(programData.toBase58()));
  if (!account.exists) throw new Error("LiteSVM did not create the oracle's ProgramData account");
  const data = Uint8Array.from(account.data);
  if (new DataView(data.buffer).getUint32(0, true) !== 3) throw new Error("not a ProgramData account");
  data[12] = 1;
  data.set(authority.toBytes(), 13);
  svm.setAccount({ ...account, data, lamports: lamports(account.lamports) });
}
