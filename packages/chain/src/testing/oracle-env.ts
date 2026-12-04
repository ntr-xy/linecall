// A ready oracle in LiteSVM: the program (with the test's admin as upgrade authority), a stake mint, the config,
// and helpers to fund wallets, register feeds and admit verifiers. Everything goes through @parallax/chain's own
// instruction builders and Chain, so the tests that use it also exercise them.

import {
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  getAssociatedTokenAddressSync,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { address, lamports } from "@solana/kit";
import { LiteSVM } from "litesvm";
import { join } from "node:path";
import { MIN_ROUND_RETENTION_SECS, type ConfigParams } from "../accounts";
import { oracleIx } from "../instructions";
import { oraclePda } from "../pda";
import { ORACLE_PROGRAM_ID } from "../programs";
import { LiteSvmChain } from "./litesvm";

/** The SBF build scripts/build-sbf.sh writes (scripts/check.sh builds every program before the TS tests). */
export const ORACLE_SO = join(import.meta.dir, "../../../../target/deploy/oracle.so");

const BPF_LOADER_UPGRADEABLE = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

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

export type TestVerifier = { authority: Keypair; verifier: PublicKey };

export class OracleEnv {
  private constructor(
    readonly svm: LiteSVM,
    readonly chain: LiteSvmChain,
    readonly admin: Keypair,
    readonly mint: PublicKey,
    readonly params: ConfigParams,
  ) {}

  static async create(options: { params?: ConfigParams; now?: number } = {}): Promise<OracleEnv> {
    const svm = new LiteSVM();
    svm.addProgramFromFile(address(ORACLE_PROGRAM_ID.toBase58()), ORACLE_SO);
    const chain = new LiteSvmChain(svm);
    chain.setTime(options.now ?? T0);
    const admin = Keypair.generate();
    chain.airdrop(admin.publicKey, 100);
    setUpgradeAuthority(svm, admin.publicKey);

    const mint = Keypair.generate();
    const rent = svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE));
    await chain.send(
      [
        SystemProgram.createAccount({
          fromPubkey: admin.publicKey,
          newAccountPubkey: mint.publicKey,
          lamports: Number(rent),
          space: MINT_SIZE,
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(mint.publicKey, 6, admin.publicKey, null),
      ],
      [admin, mint],
    );
    const params = options.params ?? TEST_PARAMS;
    await chain.send(
      [await oracleIx.initConfig({ authority: admin.publicKey, mint: mint.publicKey, params })],
      [admin],
    );
    return new OracleEnv(svm, chain, admin, mint.publicKey, params);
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

  /** Registers a feed created by the admin (who posts the bond); returns its address. */
  async registerFeed(feed: {
    name: string;
    specHash: Uint8Array;
    cadenceSecs?: number;
    offsetSecs?: number;
    tag?: string;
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
        }),
      ],
      [this.admin],
    );
    return oraclePda.feed(feed.name);
  }

  /** A registered verifier whose authority is also its operator, staked and (by default) approved. */
  async addVerifier(options: { stake?: bigint; approve?: boolean } = {}): Promise<TestVerifier> {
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
          operator: authority.publicKey,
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
