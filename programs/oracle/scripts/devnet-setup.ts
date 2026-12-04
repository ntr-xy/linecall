// Devnet setup for the oracle: create the config (the program's upgrade authority only) and register the Tokyo
// Yasukuni-dori feed with the spec hash of "tokyo-yasukuni v1" in vectors/spec_hash.json. Re-running converges:
// it updates the config if PARAMS changed, moves the feed to the vector's spec with update_feed_spec, and marks it
// rewarded (config authority).
// `approve <verifier>...` admits registered verifiers (Verifier account addresses) as the config authority.
// Everything goes through @parallax/chain (its IDL copies are checked against the build by scripts/check.sh).
// register_feed pays the bond from the wallet's associated token account for the mint (the pm-AMM faucet funds that
// account); before the move to @parallax/chain it took the wallet's only token account of the mint, whatever it was.
//
//   bun programs/oracle/scripts/devnet-setup.ts
//   bun programs/oracle/scripts/devnet-setup.ts approve <verifier> [<verifier>...]
//
// Moving to a new program (account layouts changed, so accounts are not migrated):
//   1. `solana program deploy target/deploy/oracle.so --program-id <repo>/.keys/oracle-keypair.json -u devnet`, with
//      the keypair whose address is declare_id! and Anchor.toml (scripts/build-sbf.sh refuses any other; pm-AMM
//      likewise with .keys/pmamm-keypair.json). The replaced programs' keypairs are kept as .keys/*-keypair.v2.json.
//   2. This script; it refuses to run unless that program is deployed and executable at the IDL's address.
//   3. `solana program close <old id> --bypass-warning -u devnet` (the wallet is the upgrade authority; old ids: oracle
//      FzYFZHm1g7LDijv1pU6ivMaopJ1o6Virw9rTjdaqbiYH, pm-AMM 7tBzRLqM7uYbix54XXmGxxDYXLXYm4syV1TMUvw3qHBi) returns the
//      old program's own rent. The old program's accounts (config, pool, vaults, feed) stay behind with their rent,
//      and its 10 mock-USDC feed bond is written off (v1 has no way to return it): devnet tokens, accepted.
//   4. `approve` once the verifiers have registered.
//
// SOLANA_RPC (comma-separated endpoints; default public devnet) and SOLANA_WALLET (default:
// ~/.config/solana/id.json) override the defaults.

import {
  COLLATERAL_MINT,
  endpointsFromEnv,
  explorerTx,
  fetchOracleAccount,
  feedTag,
  oracleIx,
  oraclePda,
  ORACLE_PROGRAM_ID,
  RpcChain,
  type ConfigParams,
} from "@parallax/chain";
import { fromHex, toHex } from "@parallax/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import { homedir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const WALLET = process.env.SOLANA_WALLET ?? join(homedir(), ".config/solana/id.json");
const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/** pm-AMM's devnet collateral (mock USDC, 6 decimals): stakes, bonds and rewards, so market fees fund the pool. */
const MINT = COLLATERAL_MINT;
const USDC = 1_000_000n;

const PARAMS: ConfigParams = {
  minStake: 50n * USDC,
  feedBond: 10n * USDC,
  slashAmount: 5n * USDC,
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

const wallet = Keypair.fromSecretKey(Uint8Array.from(await Bun.file(WALLET).json()));
const chain = new RpcChain({ endpoints: endpointsFromEnv(), log: (l) => console.error(l) });
const send = async (what: string, ix: Promise<Parameters<typeof chain.send>[0][number]>) =>
  console.log(`${what}: ${explorerTx(await chain.send([await ix], [wallet]))}`);

const config = oraclePda.config();
const feed = oraclePda.feed(FEED.name);

const vectors = await Bun.file(join(ROOT, "vectors/spec_hash.json")).json();
const specCase = vectors.valid.find((c: { name: string }) => c.name === FEED.vector);
if (!specCase) throw new Error(`no "${FEED.vector}" in vectors/spec_hash.json`);
const specHash = fromHex(specCase.hash);
// The spec is content-addressed; this is its path in the repo until the API serves /v1/specs/{hash}
// (then: set_feed_spec_uri).
const specUri = `specs/${specCase.hash}.json`;

console.log(`program ${ORACLE_PROGRAM_ID.toBase58()}, wallet ${wallet.publicKey.toBase58()}`);
const [deployed] = await chain.accounts([ORACLE_PROGRAM_ID]);
if (!deployed?.executable || !deployed.owner.equals(UPGRADEABLE_LOADER))
  throw new Error(`no deployed program at ${ORACLE_PROGRAM_ID.toBase58()} (the IDL's address); deploy it first`);

if (process.argv[2] === "approve") {
  const verifiers = process.argv.slice(3).map((a) => new PublicKey(a));
  if (verifiers.length === 0) throw new Error("usage: devnet-setup.ts approve <verifier> [<verifier>...]");
  for (const verifier of verifiers) {
    const v = await fetchOracleAccount(chain, "verifier", verifier);
    if (!v) throw new Error(`no Verifier account at ${verifier.toBase58()}`);
    if (v.status === "approved") {
      console.log(`verifier ${verifier.toBase58()}: already approved`);
      continue;
    }
    await send(
      `approve_verifier ${verifier.toBase58()} (operator ${v.operator.toBase58()})`,
      oracleIx.approveVerifier({ authority: wallet.publicKey, verifier }),
    );
  }
  process.exit(0);
}

// Config ----------------------------------------------------------------------------------------------------------
const existingConfig = await fetchOracleAccount(chain, "config", config);
if (!existingConfig)
  await send("init_config", oracleIx.initConfig({ authority: wallet.publicKey, mint: MINT, params: PARAMS }));
else if (!Bun.deepEquals(existingConfig.params, PARAMS))
  await send("update_config", oracleIx.updateConfig({ authority: wallet.publicKey, params: PARAMS }));
else console.log("config: up to date");

// Feed ------------------------------------------------------------------------------------------------------------
const existingFeed = await fetchOracleAccount(chain, "feed", feed);
if (!existingFeed)
  await send(
    `register_feed ${FEED.name}`,
    oracleIx.registerFeed({
      creator: wallet.publicKey,
      mint: MINT,
      creatorToken: getAssociatedTokenAddressSync(MINT, wallet.publicKey),
      name: FEED.name,
      tag: FEED.tag,
      specHash,
      specUri,
      cadenceSecs: FEED.cadenceSecs,
      offsetSecs: FEED.offsetSecs,
    }),
  );
else if (toHex(existingFeed.specHash) !== specCase.hash)
  // The wallet is the feed's custodian either way: its creator, and the config authority once it is rewarded.
  await send(
    `update_feed_spec ${FEED.name}`,
    oracleIx.updateFeedSpec({ authority: wallet.publicKey, feed, specHash, specUri }),
  );
else console.log(`feed ${FEED.name}: spec up to date`);

if (!(await fetchOracleAccount(chain, "feed", feed))!.rewarded)
  await send(
    `set_feed_rewarded ${FEED.name}`,
    oracleIx.setFeedRewarded({ authority: wallet.publicKey, feed, rewarded: true }),
  );

const f = (await fetchOracleAccount(chain, "feed", feed))!;
console.log(
  `feed ${feed.toBase58()} [${feedTag(f)}]: spec ${toHex(f.specHash)} v${f.specVersion} (${f.specUri}), ` +
    `cadence ${f.cadenceSecs}s + ${f.offsetSecs}s, quorum ${f.quorum}, bond ${f.bond}, rewarded ${f.rewarded}, ` +
    `registered ${new Date(Number(f.registeredAt) * 1000).toISOString()}`,
);
