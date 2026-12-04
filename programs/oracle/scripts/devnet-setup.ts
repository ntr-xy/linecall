// Devnet setup for the oracle: create the config (the program's upgrade authority only) and register the Tokyo
// Yasukuni-dori feed with the spec hash of "tokyo-yasukuni v1" in vectors/spec_hash.json. Re-running converges:
// it updates the config if PARAMS changed and moves the feed to the vector's spec with update_feed_spec.
//
//   scripts/build-sbf.sh oracle   # the IDL in target/idl/oracle.json
//   bun programs/oracle/scripts/devnet-setup.ts
//
// SOLANA_RPC (default: public devnet) and SOLANA_WALLET (default: ~/.config/solana/id.json) override the defaults.

import { AnchorProvider, BN, Program, Wallet, type Idl } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { homedir } from "node:os";
import { join } from "node:path";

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
};

const FEED = { name: "tokyo-yasukuni", vector: "tokyo-yasukuni v1", cadenceSecs: 600, offsetSecs: 0 };

function explorer(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

function hex(bytes: Uint8Array | number[]): string {
  return Buffer.from(bytes).toString("hex");
}

const idl: Idl = await Bun.file(join(ROOT, "target/idl/oracle.json")).json();
const secret: number[] = await Bun.file(WALLET).json();
const wallet = new Wallet(Keypair.fromSecretKey(Uint8Array.from(secret)));
const connection = new Connection(RPC, "confirmed");
const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
const program = new Program(idl, provider);
const programId = program.programId;
const pda = (...seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];

const config = pda(Buffer.from("config"));
const pool = pda(Buffer.from("pool"));
const stakeVault = pda(Buffer.from("stake_vault"), MINT.toBuffer());
const rewardVault = pda(Buffer.from("reward_vault"), MINT.toBuffer());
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
    .registerFeed(FEED.name, specHash, specUri, FEED.cadenceSecs, FEED.offsetSecs)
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
    .accountsPartial({ creator: wallet.publicKey, feed })
    .rpc();
  console.log(`update_feed_spec ${FEED.name}: ${explorer(sig)}`);
} else console.log(`feed ${FEED.name}: up to date`);

const f = await program.account.feed.fetch(feed);
console.log(
  `feed ${feed.toBase58()}: spec ${hex(f.specHash)} v${f.specVersion} (${f.specUri}), ` +
    `cadence ${f.cadenceSecs}s + ${f.offsetSecs}s, quorum ${f.quorum}, bond ${f.bond.toString()}`,
);
