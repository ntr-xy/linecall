// What each admin command would send, read from the chain: a plan of steps (one transaction each, signed by the
// command's key), with notes, warnings and refusals. Planning never sends anything; `apply` sends a plan's steps in
// order and stops at the first that fails. A plan with refusals is never applied. Every plan first checks that both
// programs (the oracle and the pm-AMM adapter) are deployed at @parallax/chain's ids: executable, owned by the
// upgradeable loader.
//
// `setup` converges a fresh deployment to its manifest (manifest.ts): it creates what is missing (the config with its
// reward pool and vaults, then each feed), converges what the config authority declares (each feed's quorum and
// tolerance, whether it is rewarded, which registered verifiers are approved), lists verifiers not registered yet as
// pending approvals, refuses a listed verifier that was revoked (approve-verifier re-admits it), notes a source that differs (its source operator manages it), and refuses everything else that
// differs, naming the command that changes it: an existing config's parameters, a feed created by another key, and a
// feed's spec, spec URI, tag, cadence, offset, source operator (or a stale one) or hours. It never changes a spec,
// hours or source implicitly, and warns before it un-rewards a feed.
//
// Every other command changes one thing, signed by whom the oracle requires (plans refuse any other signer):
//   config authority  update-config, approve-verifier, revoke-verifier, set-rewarded
//   feed custodian    update-feed-spec, retire-feed, set-source-operator, set-hours (the creator, or the config
//                     authority once the feed is rewarded: `Feed::custodian`, @parallax/chain's feedCustodian)
//   feed creator      set-feed-spec-uri
//   source operator   set-source (only while the custodian is who appointed it)
//   anyone            sync-rounds (the rounds `sync_round_source` would sync, earliest first: those whose window starts
//                     within SYNC_ALONE_WITHIN_SECS alone, the rest SYNC_ROUNDS_PER_TX per transaction, each due by
//                     its earliest window)

import {
  allDecoded,
  BPF_LOADER_UPGRADEABLE,
  COLLATERAL_MINT,
  explorerTx,
  feedCustodian,
  feedTag,
  fetchOracleAccount,
  oracleAccountsWhere,
  oracleIx,
  oraclePda,
  ORACLE_PROGRAM_ID,
  PMAMM_PROGRAM_ID,
  roundAwaitsSync,
  sourceOperatorCurrent,
  syncBatches,
  tokenBalance,
  unresolvedMarkets,
  type Chain,
  type Config,
  type ConfigParams,
  type Feed,
  type SendOptions,
} from "@parallax/chain";
import { formatSource, toHex, type SourceLocator } from "@parallax/core";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { formatHours } from "./hours";
import type { FeedPlan, Manifest, SpecFile } from "./manifest";

export type Step = { what: string; instructions: TransactionInstruction[]; options?: SendOptions };
export type Plan = { steps: Step[]; notes: string[]; warnings: string[]; refusals: string[] };

/**
 * `sync-rounds` sends a round whose window starts within this many seconds in a transaction of its own: a batch is
 * due by its earliest window, and a late landing would revert the syncs of every later round with it.
 */
export const SYNC_ALONE_WITHIN_SECS = 120;

const emptyPlan = (): Plan => ({ steps: [], notes: [], warnings: [], refusals: [] });
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const usdc = (base: bigint) => `${(Number(base) / 1e6).toFixed(6)} mUSDC`;
const iso = (unixSecs: bigint) => new Date(Number(unixSecs) * 1000).toISOString();
const b58 = (k: PublicKey) => k.toBase58();

/** The fields of the params that differ, as `field: chain → wanted`. */
function paramDrift(onChain: ConfigParams, wanted: ConfigParams): string[] {
  return (Object.keys(wanted) as (keyof ConfigParams)[])
    .filter((k) => json(onChain[k]) !== json(wanted[k]))
    .map((k) => `${k}: ${json(onChain[k])} → ${json(wanted[k])}`);
}

/** Refuses unless both programs are deployed at @parallax/chain's ids: executable, owned by the upgradeable loader. */
async function checkPrograms(chain: Chain, plan: Plan): Promise<boolean> {
  const programs = [
    ["oracle", ORACLE_PROGRAM_ID],
    ["pm-AMM adapter", PMAMM_PROGRAM_ID],
  ] as const;
  const infos = await chain.accounts(programs.map(([, id]) => id));
  programs.forEach(([name, id], i) => {
    const info = infos[i];
    if (!info) plan.refusals.push(`no ${name} deployed at ${b58(id)}`);
    else if (!info.executable || !info.owner.equals(BPF_LOADER_UPGRADEABLE))
      plan.refusals.push(
        `${name} ${b58(id)} is not a program of the upgradeable loader (owner ${b58(info.owner)}, executable ${info.executable})`,
      );
  });
  if (plan.refusals.length > 0) return false;
  plan.notes.push(`oracle ${b58(ORACLE_PROGRAM_ID)} and pm-AMM adapter ${b58(PMAMM_PROGRAM_ID)}: deployed`);
  return true;
}

/** The config, or a refusal (none on this cluster yet). */
async function configOf(chain: Chain, plan: Plan): Promise<Config | null> {
  const config = await fetchOracleAccount(chain, "config", oraclePda.config());
  if (!config)
    plan.refusals.push(
      `no oracle config at ${b58(oraclePda.config())}: parallax-admin setup <manifest.json> creates it`,
    );
  return config;
}

/** The feed named `name`, or a refusal. */
async function feedNamed(chain: Chain, name: string, plan: Plan): Promise<{ address: PublicKey; feed: Feed } | null> {
  const address = oraclePda.feed(name);
  const feed = await fetchOracleAccount(chain, "feed", address);
  if (!feed) {
    plan.refusals.push(`no feed ${name} (${b58(address)})`);
    return null;
  }
  return { address, feed };
}

/** Refuses unless `signer` is `who` (`role` names it in the refusal). */
function requireSigner(plan: Plan, signer: PublicKey, who: PublicKey, role: string): void {
  if (!signer.equals(who)) plan.refusals.push(`${role} is ${b58(who)}, not the signer ${b58(signer)}`);
}

/** How many of the adapter's unresolved markets follow the feed at `address`. */
async function openMarketsOn(chain: Chain, address: PublicKey): Promise<number> {
  return allDecoded(await unresolvedMarkets(chain)).filter((m) => m.account.feed.equals(address)).length;
}

/**
 * Warnings for `set_feed_rewarded name rewarded` on `feed`: un-rewarding hands custody back to the creator; either
 * way, a source operator whose appointer is not the new custodian goes stale.
 */
function rewardedWarnings(
  name: string,
  feed: Feed,
  authority: PublicKey,
  rewarded: boolean,
  openMarkets: number,
): string[] {
  const warnings: string[] = [];
  if (!rewarded)
    warnings.push(
      `UN-REWARDING ${name} RETURNS ITS CUSTODY TO ITS CREATOR ${b58(feed.creator)}: from then on the creator alone can change its spec or hours or retire it, which turns the windows its open markets follow into failed ones (they resolve NO); ${openMarkets} unresolved market(s) follow it now. Its rounds stop earning rewards and no new market opens on it`,
    );
  const custodian = rewarded ? authority : feed.creator;
  if (!feed.sourceOperatorAppointer.equals(custodian))
    warnings.push(
      `${name}'s source operator ${b58(feed.sourceOperator)} (appointed by ${b58(feed.sourceOperatorAppointer)}) goes stale: it cannot change the source until the new custodian ${b58(custodian)} appoints one (parallax-admin set-source-operator ${name} <pubkey>, signed by it)`,
    );
  return warnings;
}

/** How an existing feed differs from its manifest entry in what only another command changes (refused in setup). */
function feedDrift(name: string, feed: Feed, config: Config, want: FeedPlan): string[] {
  const drift: string[] = [];
  const differs = (what: string, chain: string | number, wanted: string | number, how: string) => {
    if (chain !== wanted) drift.push(`${what} is ${chain}, the manifest says ${wanted} (${how})`);
  };
  const reRegister = `fixed at registration: register a feed under a new name, then parallax-admin retire-feed ${name}`;
  differs(
    "spec",
    toHex(feed.specHash),
    want.specHex,
    `never changed implicitly: parallax-admin update-feed-spec ${name} <spec.json>, which starts a new stats epoch`,
  );
  differs("spec URI", feed.specUri, want.specUri, `parallax-admin set-feed-spec-uri ${name} <uri>, by its creator`);
  differs("tag", feedTag(feed), want.tag, reRegister);
  differs("cadence", feed.cadenceSecs, want.cadenceSecs, reRegister);
  differs("offset", feed.offsetSecs, want.offsetSecs, reRegister);
  differs(
    "source operator",
    b58(feed.sourceOperator),
    b58(want.sourceOperator),
    `parallax-admin set-source-operator ${name} <pubkey>, by its custodian`,
  );
  if (!sourceOperatorCurrent(feed, config))
    drift.push(
      `source operator ${b58(feed.sourceOperator)} is stale: appointed by ${b58(feed.sourceOperatorAppointer)}, not the feed's custodian ${b58(feedCustodian(feed, config))}, so it cannot change the source (parallax-admin set-source-operator ${name} <pubkey>, by the custodian)`,
    );
  differs(
    "hours",
    formatHours(feed.hours),
    formatHours(want.hours),
    `parallax-admin set-hours ${name} <hours>, which starts a new stats epoch`,
  );
  differs("status", feed.status, "active", "a retired feed stays retired: register a feed under a new name");
  return drift;
}

// ---------------------------------------------------------------------------------------------------------------------
// setup

export async function setupPlan(chain: Chain, signer: PublicKey, manifest: Manifest): Promise<Plan> {
  const plan = emptyPlan();
  if (!(await checkPrograms(chain, plan))) return plan;
  const mint = COLLATERAL_MINT;

  // Config, reward pool and vaults ------------------------------------------------------------------------------------
  const config: Config | null = await fetchOracleAccount(chain, "config", oraclePda.config());
  if (!config) {
    plan.steps.push({
      what: `init_config (mint ${b58(mint)}, authority ${b58(signer)}): config, reward pool, stake vault, reward vault ${b58(oraclePda.rewardVault(mint))} and treasury; params ${json(manifest.params)}`,
      instructions: [await oracleIx.initConfig({ authority: signer, mint, params: manifest.params })],
    });
  } else {
    const drift = paramDrift(config.params, manifest.params);
    if (drift.length > 0)
      plan.refusals.push(
        `config params differ from the manifest (${drift.join("; ")}): change them deliberately with parallax-admin update-config <params.json>`,
      );
    if (!config.mint.equals(mint))
      plan.refusals.push(`config mint is ${b58(config.mint)}, not the collateral ${b58(mint)}`);
    requireSigner(plan, signer, config.authority, "the config authority");
    const [vault] = await chain.accounts([oraclePda.rewardVault(mint)]);
    if (!vault) plan.refusals.push(`the config has no reward vault at ${b58(oraclePda.rewardVault(mint))}`);
    else if (drift.length === 0)
      plan.notes.push(`config: up to date; reward vault ${b58(oraclePda.rewardVault(mint))}`);
  }
  const params = manifest.params; // the config's, once the plan has run (refused otherwise)
  const authority = config ? config.authority : signer;

  // Feeds ----------------------------------------------------------------------------------------------------------
  const creatorToken = getAssociatedTokenAddressSync(mint, signer);
  let bonds = 0n;
  for (const want of manifest.feeds) {
    const stepsBefore = plan.steps.length;
    const address = oraclePda.feed(want.name);
    const feed = await fetchOracleAccount(chain, "feed", address);
    let terms: { quorum: number; tolerance: Feed["tolerance"] };
    let rewarded: boolean;
    if (!feed) {
      bonds += params.feedBond;
      plan.steps.push({
        what: `register_feed ${want.name} [${want.tag}] at ${b58(address)}: spec ${want.specHex} (${want.specUri}), source ${formatSource(want.source)}, source operator ${b58(want.sourceOperator)}, hours ${formatHours(want.hours)}, cadence ${want.cadenceSecs} s + ${want.offsetSecs} s; bond ${usdc(params.feedBond)}`,
        instructions: [
          await oracleIx.registerFeed({
            creator: signer,
            mint,
            creatorToken,
            name: want.name,
            tag: want.tag,
            specHash: want.specHash,
            specUri: want.specUri,
            cadenceSecs: want.cadenceSecs,
            offsetSecs: want.offsetSecs,
            hours: want.hours,
            source: want.source,
            sourceOperator: want.sourceOperator,
          }),
        ],
      });
      // register_feed gives the feed the config's terms and leaves it unrewarded.
      terms = { quorum: params.quorum, tolerance: params.tolerance };
      rewarded = false;
    } else {
      // A config exists if a feed does (register_feed reads it).
      if (!feed.creator.equals(signer)) {
        plan.refusals.push(
          `feed ${want.name} (${b58(address)}) was registered by ${b58(feed.creator)}, not the signer ${b58(signer)}: its name is taken (choose another) or the wrong key signs`,
        );
        continue;
      }
      const drift = feedDrift(want.name, feed, config!, want);
      if (drift.length > 0) plan.refusals.push(`feed ${want.name}: ${drift.join("; ")}`);
      if (formatSource(feed.source) !== formatSource(want.source))
        plan.notes.push(
          `feed ${want.name} reads ${formatSource(feed.source)}, the manifest says ${formatSource(want.source)}: its source operator manages the source (parallax-admin set-source ${want.name} <source>, signed by it); setup leaves it`,
        );
      terms = { quorum: feed.quorum, tolerance: feed.tolerance };
      rewarded = feed.rewarded;
      if (rewarded !== want.rewarded)
        plan.warnings.push(
          ...rewardedWarnings(want.name, feed, authority, want.rewarded, await openMarketsOn(chain, address)),
        );
    }
    if (json(terms) !== json({ quorum: want.quorum, tolerance: want.tolerance }))
      plan.steps.push({
        what: `update_feed_terms ${want.name}: quorum ${terms.quorum} → ${want.quorum}, tolerance ${json(terms.tolerance)} → ${json(want.tolerance)}`,
        instructions: [
          await oracleIx.updateFeedTerms({
            authority: signer,
            feed: address,
            quorum: want.quorum,
            tolerance: want.tolerance,
          }),
        ],
      });
    if (rewarded !== want.rewarded)
      plan.steps.push({
        what: `set_feed_rewarded ${want.name} ${want.rewarded}${want.rewarded ? " (the config authority becomes its custodian)" : " (its creator becomes its custodian again)"}`,
        instructions: [await oracleIx.setFeedRewarded({ authority: signer, feed: address, rewarded: want.rewarded })],
      });
    if (feed && plan.steps.length === stepsBefore) plan.notes.push(`feed ${want.name}: up to date`);
  }
  if (bonds > 0n) {
    const balance = (await tokenBalance(chain, creatorToken)) ?? 0n;
    if (balance < bonds)
      plan.refusals.push(
        `the signer's collateral account ${b58(creatorToken)} holds ${usdc(balance)}; the feeds' bonds need ${usdc(bonds)}`,
      );
  }

  // Verifiers ------------------------------------------------------------------------------------------------------
  for (const verifier of manifest.verifiers) {
    const v = await fetchOracleAccount(chain, "verifier", verifier);
    if (!v)
      plan.notes.push(
        `pending approval: verifier ${b58(verifier)} has not registered yet; once it has: parallax-admin approve-verifier ${b58(verifier)}`,
      );
    else if (v.status === "approved") plan.notes.push(`verifier ${b58(verifier)}: approved`);
    // A revocation is a decision of the config authority: setup never undoes it implicitly.
    else if (v.status === "revoked")
      plan.refusals.push(
        `verifier ${b58(verifier)} was revoked; setup does not re-admit it: drop it from the manifest, or re-admit it deliberately with parallax-admin approve-verifier ${b58(verifier)}`,
      );
    else
      plan.steps.push({
        what: `approve_verifier ${b58(verifier)} (operator ${b58(v.operator)}, stake ${usdc(v.stake)})`,
        instructions: [await oracleIx.approveVerifier({ authority: signer, verifier })],
      });
  }
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------------
// Config authority

export async function updateConfigPlan(chain: Chain, signer: PublicKey, params: ConfigParams): Promise<Plan> {
  const plan = emptyPlan();
  if (!(await checkPrograms(chain, plan))) return plan;
  const config = await configOf(chain, plan);
  if (!config) return plan;
  requireSigner(plan, signer, config.authority, "the config authority");
  const drift = paramDrift(config.params, params);
  if (drift.length === 0) {
    plan.notes.push("config params: already as given");
    return plan;
  }
  plan.notes.push(
    "existing feeds keep their own quorum and tolerance (the config's are what register_feed gives a new feed)",
  );
  plan.steps.push({
    what: `update_config: ${drift.join("; ")}`,
    instructions: [await oracleIx.updateConfig({ authority: signer, params })],
  });
  return plan;
}

async function verifierStatusPlan(
  chain: Chain,
  signer: PublicKey,
  verifier: PublicKey,
  status: "approved" | "revoked",
): Promise<Plan> {
  const plan = emptyPlan();
  if (!(await checkPrograms(chain, plan))) return plan;
  const config = await configOf(chain, plan);
  if (!config) return plan;
  requireSigner(plan, signer, config.authority, "the config authority");
  const v = await fetchOracleAccount(chain, "verifier", verifier);
  if (!v) {
    plan.refusals.push(
      `no Verifier account at ${b58(verifier)} (it registers itself first: parallax-verifier register; give its Verifier account, not its authority)`,
    );
    return plan;
  }
  if (v.status === status) {
    plan.notes.push(`verifier ${b58(verifier)}: already ${status}`);
    return plan;
  }
  const who = `${b58(verifier)} (operator ${b58(v.operator)}, stake ${usdc(v.stake)})`;
  if (status === "approved")
    plan.steps.push({
      what: `approve_verifier ${who}: it may commit from now on`,
      instructions: [await oracleIx.approveVerifier({ authority: signer, verifier })],
    });
  else {
    plan.warnings.push(
      `REVOKING ${b58(verifier)} stops it committing from now on; commits it already made still reveal and settle`,
    );
    plan.steps.push({
      what: `revoke_verifier ${who}`,
      instructions: [await oracleIx.revokeVerifier({ authority: signer, verifier })],
    });
  }
  return plan;
}

export const approveVerifierPlan = (chain: Chain, signer: PublicKey, verifier: PublicKey) =>
  verifierStatusPlan(chain, signer, verifier, "approved");

export const revokeVerifierPlan = (chain: Chain, signer: PublicKey, verifier: PublicKey) =>
  verifierStatusPlan(chain, signer, verifier, "revoked");

export async function setRewardedPlan(chain: Chain, signer: PublicKey, name: string, rewarded: boolean): Promise<Plan> {
  const plan = emptyPlan();
  if (!(await checkPrograms(chain, plan))) return plan;
  const config = await configOf(chain, plan);
  const found = await feedNamed(chain, name, plan);
  if (!config || !found) return plan;
  const { address, feed } = found;
  requireSigner(plan, signer, config.authority, "the config authority");
  if (feed.rewarded === rewarded) {
    plan.notes.push(`feed ${name} is already ${rewarded ? "rewarded" : "unrewarded"}`);
    return plan;
  }
  plan.warnings.push(...rewardedWarnings(name, feed, config.authority, rewarded, await openMarketsOn(chain, address)));
  if (rewarded)
    plan.notes.push(
      `the config authority becomes ${name}'s custodian (its spec, hours, retirement and source operator); its Final rounds earn rewards and markets may open on it`,
    );
  plan.steps.push({
    what: `set_feed_rewarded ${name} ${rewarded}`,
    instructions: [await oracleIx.setFeedRewarded({ authority: signer, feed: address, rewarded })],
  });
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------------
// Feed custodian, creator and source operator

/** The feed and the config, refusing unless the signer is the feed's custodian. */
async function asCustodian(
  chain: Chain,
  signer: PublicKey,
  name: string,
  plan: Plan,
): Promise<{ address: PublicKey; feed: Feed; config: Config } | null> {
  if (!(await checkPrograms(chain, plan))) return null;
  const config = await configOf(chain, plan);
  const found = await feedNamed(chain, name, plan);
  if (!config || !found) return null;
  requireSigner(
    plan,
    signer,
    feedCustodian(found.feed, config),
    `feed ${name}'s custodian (${found.feed.rewarded ? "the config authority: it is rewarded" : "its creator: it is unrewarded"})`,
  );
  return { ...found, config };
}

export async function updateFeedSpecPlan(
  chain: Chain,
  signer: PublicKey,
  name: string,
  spec: SpecFile,
  specUri: string | undefined,
): Promise<Plan> {
  const plan = emptyPlan();
  const found = await asCustodian(chain, signer, name, plan);
  if (!found) return plan;
  const { address, feed } = found;
  if (feed.status !== "active") plan.refusals.push(`feed ${name} is ${feed.status}`);
  if (spec.platform !== feed.source.platform)
    plan.refusals.push(`the spec reads ${spec.platform}; feed ${name}'s source is on ${feed.source.platform}`);
  if (toHex(feed.specHash) === spec.specHex) {
    plan.notes.push(`feed ${name} already has spec ${spec.specHex}`);
    return plan;
  }
  const uri = specUri ?? `specs/${spec.specHex}.json`;
  const markets = await openMarketsOn(chain, address);
  plan.warnings.push(
    `A NEW SPEC FOR ${name} STARTS A NEW STATS EPOCH (${feed.statsEpoch} → ${feed.statsEpoch + 1}; spec version ${feed.specVersion} → ${feed.specVersion + 1}): its clean rounds (${feed.cleanRounds}), failures (${feed.failures}) and hour histogram start over, so no market opens on it until it has rebuilt its history; rounds already open keep the old spec and are not recorded`,
    `OPEN MARKETS ON THE OLD SPEC ARE PUSHED TO NO (architecture §12: markets pin their spec): ${markets} unresolved market(s) follow ${name} now. Pause the feed in the keeper's pause list and let its open markets resolve before applying`,
  );
  plan.steps.push({
    what: `update_feed_spec ${name}: ${toHex(feed.specHash)} (${feed.specUri}) → ${spec.specHex} (${uri})`,
    instructions: [
      await oracleIx.updateFeedSpec({ authority: signer, feed: address, specHash: spec.specHash, specUri: uri }),
    ],
  });
  return plan;
}

export async function setFeedSpecUriPlan(chain: Chain, signer: PublicKey, name: string, uri: string): Promise<Plan> {
  const plan = emptyPlan();
  if (!(await checkPrograms(chain, plan))) return plan;
  const found = await feedNamed(chain, name, plan);
  if (!found) return plan;
  const { address, feed } = found;
  requireSigner(plan, signer, feed.creator, `feed ${name}'s creator`);
  if (feed.specUri === uri) {
    plan.notes.push(`feed ${name}'s spec URI is already ${uri}`);
    return plan;
  }
  plan.steps.push({
    what: `set_feed_spec_uri ${name}: ${feed.specUri} → ${uri} (the spec ${toHex(feed.specHash)} itself is unchanged)`,
    instructions: [await oracleIx.setFeedSpecUri({ creator: signer, feed: address, specUri: uri })],
  });
  return plan;
}

export async function retireFeedPlan(chain: Chain, signer: PublicKey, name: string): Promise<Plan> {
  const plan = emptyPlan();
  const found = await asCustodian(chain, signer, name, plan);
  if (!found) return plan;
  const { address, feed, config } = found;
  if (feed.status !== "active") {
    plan.refusals.push(`feed ${name} is ${feed.status}`);
    return plan;
  }
  const destination = getAssociatedTokenAddressSync(config.mint, feed.creator);
  const markets = await openMarketsOn(chain, address);
  plan.warnings.push(
    `RETIRING ${name} CANNOT BE UNDONE: no round opens on it again (rounds already open still settle), so every market following a later window resolves NO; ${markets} unresolved market(s) follow it now. Pause it in the keeper's pause list and let its markets resolve first. Its bond of ${usdc(feed.bond)} returns to its creator ${b58(feed.creator)} (${b58(destination)})`,
  );
  plan.steps.push({
    what: `retire_feed ${name} (${b58(address)}): bond ${usdc(feed.bond)} to the creator's collateral account ${b58(destination)}`,
    instructions: [
      createAssociatedTokenAccountIdempotentInstruction(signer, destination, feed.creator, config.mint),
      await oracleIx.retireFeed({ authority: signer, mint: config.mint, feed: address, destination }),
    ],
  });
  return plan;
}

export async function setSourcePlan(
  chain: Chain,
  signer: PublicKey,
  name: string,
  source: SourceLocator,
): Promise<Plan> {
  const plan = emptyPlan();
  if (!(await checkPrograms(chain, plan))) return plan;
  const config = await configOf(chain, plan);
  const found = await feedNamed(chain, name, plan);
  if (!config || !found) return plan;
  const { address, feed } = found;
  if (feed.status !== "active") plan.refusals.push(`feed ${name} is ${feed.status}`);
  requireSigner(plan, signer, feed.sourceOperator, `feed ${name}'s source operator`);
  if (!sourceOperatorCurrent(feed, config))
    plan.refusals.push(
      `feed ${name}'s source operator is stale: appointed by ${b58(feed.sourceOperatorAppointer)}, not the custodian ${b58(feedCustodian(feed, config))}, who re-appoints one: parallax-admin set-source-operator ${name} <pubkey>`,
    );
  if (formatSource(feed.source) === formatSource(source)) {
    plan.notes.push(`feed ${name} already reads ${formatSource(source)}`);
    return plan;
  }
  plan.steps.push({
    what: `set_feed_source ${name}: ${formatSource(feed.source)} → ${formatSource(source)}`,
    instructions: [await oracleIx.setFeedSource({ operator: signer, feed: address, source })],
  });
  plan.notes.push(
    `rounds of ${name} already open keep their source until synced: the keeper syncs those not yet started, or run parallax-admin sync-rounds ${name}`,
  );
  return plan;
}

export async function setSourceOperatorPlan(
  chain: Chain,
  signer: PublicKey,
  name: string,
  operator: PublicKey,
): Promise<Plan> {
  const plan = emptyPlan();
  const found = await asCustodian(chain, signer, name, plan);
  if (!found) return plan;
  const { address, feed } = found;
  // Appointing the same operator again is how a custodian re-arms it (the signer becomes its appointer).
  if (feed.sourceOperator.equals(operator) && feed.sourceOperatorAppointer.equals(signer)) {
    plan.notes.push(`feed ${name}'s source operator is already ${b58(operator)}, appointed by the signer`);
    return plan;
  }
  plan.steps.push({
    what: `set_feed_source_operator ${name}: ${b58(feed.sourceOperator)} (appointed by ${b58(feed.sourceOperatorAppointer)}) → ${b58(operator)} (appointed by the signer, the feed's custodian)`,
    instructions: [await oracleIx.setFeedSourceOperator({ authority: signer, feed: address, operator })],
  });
  return plan;
}

export async function setHoursPlan(chain: Chain, signer: PublicKey, name: string, hours: number): Promise<Plan> {
  const plan = emptyPlan();
  const found = await asCustodian(chain, signer, name, plan);
  if (!found) return plan;
  const { address, feed } = found;
  if (feed.status !== "active") plan.refusals.push(`feed ${name} is ${feed.status}`);
  if (feed.hours === hours) {
    plan.notes.push(`feed ${name} already operates ${formatHours(hours)}`);
    return plan;
  }
  plan.warnings.push(
    `CHANGING THE HOURS OF ${name} STARTS A NEW STATS EPOCH (${feed.statsEpoch} → ${feed.statsEpoch + 1}): its clean rounds (${feed.cleanRounds}), failures (${feed.failures}) and hour histogram start over, so it is not market-eligible again until it has rebuilt its history; rounds already open stay in the old epoch and take no new market`,
  );
  plan.steps.push({
    what: `set_feed_hours ${name}: ${formatHours(feed.hours)} → ${formatHours(hours)} (signed by the feed's custodian)`,
    instructions: [await oracleIx.setFeedHours({ authority: signer, feed: address, hours })],
  });
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------------
// Anyone

export async function syncRoundsPlan(chain: Chain, name: string): Promise<Plan> {
  const plan = emptyPlan();
  if (!(await checkPrograms(chain, plan))) return plan;
  const found = await feedNamed(chain, name, plan);
  if (!found) return plan;
  const { address, feed } = found;
  const now = await chain.now();
  const windows = allDecoded(await oracleAccountsWhere(chain, "round", { feed: address }))
    .filter((r) => roundAwaitsSync(r.account, feed, now))
    .map((r) => r.account.windowStart);
  if (windows.length === 0) plan.notes.push(`no round of ${name} awaits a sync to ${formatSource(feed.source)}`);
  for (const batch of syncBatches(windows, BigInt(now + SYNC_ALONE_WITHIN_SECS)))
    plan.steps.push({
      what: `sync_round_source ${name} → ${formatSource(feed.source)}: ${batch.map(iso).join(", ")}`,
      instructions: await Promise.all(
        batch.map((windowStart) => oracleIx.syncRoundSource({ feed: address, windowStart })),
      ),
      // A round can be synced only before its window starts.
      options: { deadline: Number(batch[0]!) },
    });
  return plan;
}

// ---------------------------------------------------------------------------------------------------------------------

/** The plan as the operator reads it. */
export function describePlan(plan: Plan): string {
  const lines: string[] = [];
  for (const w of plan.warnings) lines.push(`WARNING: ${w}`);
  for (const r of plan.refusals) lines.push(`REFUSED: ${r}`);
  for (const n of plan.notes) lines.push(`  ${n}`);
  if (plan.steps.length === 0) lines.push("nothing to send");
  plan.steps.forEach((s, i) => lines.push(`${i + 1}. ${s.what}`));
  return lines.join("\n");
}

/** Sends the plan's steps in order, signed by `signer`; returns their signatures. Throws at the first that fails. */
export async function apply(chain: Chain, plan: Plan, signer: Keypair, log: (line: string) => void): Promise<string[]> {
  if (plan.refusals.length > 0) throw new Error(`the plan has refusals:\n${plan.refusals.join("\n")}`);
  const signatures: string[] = [];
  for (const step of plan.steps) {
    const signature = await chain.send(step.instructions, [signer], step.options);
    log(`${step.what}: ${explorerTx(signature)}`);
    signatures.push(signature);
  }
  return signatures;
}
