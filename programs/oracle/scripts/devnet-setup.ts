// Devnet setup for the oracle: create the config (the program's upgrade authority only) and register the Tokyo
// Yasukuni-dori feed with the spec hash of "tokyo-yasukuni v1" in vectors/spec_hash.json. Re-running converges:
// it updates the config if PARAMS changed, moves the feed to the vector's spec with update_feed_spec, and marks it
// rewarded (config authority).
// `approve <verifier>...` admits registered verifiers (Verifier account addresses) as the config authority.
//
//   scripts/build-sbf.sh oracle   # the IDL in target/idl/oracle.json
//   bun programs/oracle/scripts/devnet-setup.ts
//   bun programs/oracle/scripts/devnet-setup.ts approve <verifier> [<verifier>...]
//
// Moving to a new program (account layouts changed, so accounts are not migrated):
//   1. `solana program deploy target/deploy/oracle.so --program-id <repo>/.keys/oracle-keypair.json -u devnet`, with
//      the keypair whose address is declare_id! and Anchor.toml.
//   2. This script; it refuses to run unless that program is deployed and executable at the IDL's address.
//   3. `solana program close <old id> --bypass-warning -u devnet` (the wallet is the upgrade authority) returns the
//      old program's own rent. The old program's accounts (config, pool, vaults, feed) stay behind with their rent,
//      and its 10 mock-USDC feed bond is written off (v1 has no way to return it): devnet tokens, accepted.
//   4. `approve` once the verifiers have registered.
//
// SOLANA_RPC (default: public devnet) and SOLANA_WALLET (default: ~/.config/solana/id.json) override the defaults.

import { AnchorProvider, BN, Program, Wallet } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { homedir } from "node:os";
import { join } from "node:path";
// Generated with the IDL by scripts/build-sbf.sh oracle.
import type { Oracle } from "../../../target/types/oracle";

const ROOT = join(import.meta.dir, "../../..");
const RPC = process.env.SOLANA_RPC ?? "https://api.devnet.solana.com";
const WALLET = process.env.SOLANA_WALLET ?? join(homedir(), ".config/solana/id.json");

const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** pm-AMM's devnet collateral (mock USDC, 6 decimals): stakes, bonds and rewards, so market fees fund the pool. */
const MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const USDC = 1_000_000;

const PARAMS = {
  minStake: new BN(50 * USDC),
  feedBond: new BN(10 * USDC),
  slashAmount: new BN(5 * USDC),
  quorum: 2,
  tolerance: { abs: 2, bps: 300 },
  // A 60 s window plus post-roll and segment availability, then up to 8 minutes for verifiers that share one
  // machine and read one window at a time, then 2 minutes to reveal.
  phases: { observeSecs: 90, commitSecs: 480, revealSecs: 120 },
  roundRetentionSecs: 24 * 3600,
  // Rounds open up to 2 hours ahead of their window.
  maxOpenLeadSecs: 2 * 3600,
  // A Final round of a rewarded feed takes 10% of the unallocated reward pool.
  allocationBps: 1000,
};

const FEED = { name: "tokyo-yasukuni", tag: "yasukuni", vector: "tokyo-yasukuni v1", cadenceSecs: 600, offsetSecs: 0 };

function explorer(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

function hex(bytes: Uint8Array | number[]): string {
  return Buffer.from(bytes).toString("hex");
}

const idl: Oracle = await Bun.file(join(ROOT, "target/idl/oracle.json")).json();
const secret: number[] = await Bun.file(WALLET).json();
const wallet = new Wallet(Keypair.fromSecretKey(Uint8Array.from(secret)));
const connection = new Connection(RPC, "confirmed");
const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
const program = new Program<Oracle>(idl, provider);
const programId = program.programId;
const pda = (...seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];

const config = pda(Buffer.from("config"));
const pool = pda(Buffer.from("pool"));
const stakeVault = pda(Buffer.from("stake_vault"), MINT.toBuffer());
const rewardVault = pda(Buffer.from("reward_vault"), MINT.toBuffer());
const treasury = pda(Buffer.from("treasury"), MINT.toBuffer());
const feed = pda(Buffer.from("feed"), Buffer.from(FEED.name));
const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], UPGRADEABLE_LOADER)[0];

const vectors = await Bun.file(join(ROOT, "vectors/spec_hash.json")).json();
const specCase = vectors.valid.find((c: { name: string }) => c.name === FEED.vector);
if (!specCase) throw new Error(`no "${FEED.vector}" in vectors/spec_hash.json`);
const specHash = [...Buffer.from(specCase.hash, "hex")];
// The spec is content-addressed; this is its path in the repo until the API serves /v1/specs/{hash}
// (then: set_feed_spec_uri).
const specUri = `specs/${specCase.hash}.json`;

console.log(`program ${programId.toBase58()}, wallet ${wallet.publicKey.toBase58()}, rpc ${RPC}`);
const deployed = await connection.getAccountInfo(programId);
if (!deployed?.executable || !deployed.owner.equals(UPGRADEABLE_LOADER))
  throw new Error(`no deployed program at ${programId.toBase58()} (the IDL's address); deploy it first`);

if (process.argv[2] === "approve") {
  const verifiers = process.argv.slice(3).map((a) => new PublicKey(a));
  if (verifiers.length === 0) throw new Error("usage: devnet-setup.ts approve <verifier> [<verifier>...]");
  for (const verifier of verifiers) {
    const v = await program.account.verifier.fetch(verifier);
    if ("approved" in v.status) {
      console.log(`verifier ${verifier.toBase58()}: already approved`);
      continue;
    }
    const sig = await program.methods
      .approveVerifier()
      .accountsPartial({ authority: wallet.publicKey, config, verifier })
      .rpc();
    console.log(`approve_verifier ${verifier.toBase58()} (operator ${v.operator.toBase58()}): ${explorer(sig)}`);
  }
  process.exit(0);
}

// Config ----------------------------------------------------------------------------------------------------------
const existingConfig = await program.account.config.fetchNullable(config);
if (!existingConfig) {
  const sig = await program.methods
    .initConfig(PARAMS)
    .accountsPartial({
      authority: wallet.publicKey,
      program: programId,
      programData,
      config,
      pool,
      mint: MINT,
      stakeVault,
      rewardVault,
      treasury,
      tokenProgram: TOKEN_PROGRAM,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log(`init_config: ${explorer(sig)}`);
} else if (JSON.stringify(existingConfig.params) !== JSON.stringify(PARAMS)) {
  const sig = await program.methods.updateConfig(PARAMS).accountsPartial({ authority: wallet.publicKey, config }).rpc();
  console.log(`update_config: ${explorer(sig)}`);
} else console.log("config: up to date");

// Feed ------------------------------------------------------------------------------------------------------------
const existingFeed = await program.account.feed.fetchNullable(feed);
if (!existingFeed) {
  const accounts = await connection.getTokenAccountsByOwner(wallet.publicKey, { mint: MINT });
  if (accounts.value.length !== 1)
    throw new Error(`expected one ${MINT.toBase58()} token account for the bond, found ${accounts.value.length}`);
  const sig = await program.methods
    .registerFeed(FEED.name, FEED.tag, specHash, specUri, FEED.cadenceSecs, FEED.offsetSecs)
    .accountsPartial({
      creator: wallet.publicKey,
      config,
      feed,
      creatorToken: accounts.value[0]!.pubkey,
      stakeVault,
      tokenProgram: TOKEN_PROGRAM,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  console.log(`register_feed ${FEED.name}: ${explorer(sig)}`);
} else if (hex(existingFeed.specHash) !== specCase.hash) {
  const sig = await program.methods
    .updateFeedSpec(specHash, specUri)
    .accountsPartial({ authority: wallet.publicKey, config, feed })
    .rpc();
  console.log(`update_feed_spec ${FEED.name}: ${explorer(sig)}`);
} else console.log(`feed ${FEED.name}: spec up to date`);

if (!(await program.account.feed.fetch(feed)).rewarded) {
  const sig = await program.methods
    .setFeedRewarded(true)
    .accountsPartial({ authority: wallet.publicKey, config, feed })
    .rpc();
  console.log(`set_feed_rewarded ${FEED.name}: ${explorer(sig)}`);
}

const f = await program.account.feed.fetch(feed);
console.log(
  `feed ${feed.toBase58()} [${Buffer.from(f.tag.slice(0, f.tagLen)).toString()}]: ` +
    `spec ${hex(f.specHash)} v${f.specVersion} (${f.specUri}), ` +
    `cadence ${f.cadenceSecs}s + ${f.offsetSecs}s, quorum ${f.quorum}, bond ${f.bond.toString()}, ` +
    `rewarded ${f.rewarded}, registered ${new Date(f.registeredAt.toNumber() * 1000).toISOString()}`,
);
