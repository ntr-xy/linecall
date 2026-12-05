// What each admin command would send, read from the chain: a plan of steps (one transaction each, signed by the
// command's key), with notes, warnings and refusals. Planning never sends anything; `apply` sends a plan's steps in
// order and stops at the first that fails. A plan with refusals is never applied.
//
// `setup` converges a fresh deployment to its manifest (manifest.ts): it creates what is missing (the config with its
// reward pool and vaults, then each feed), converges what the config authority declares (each feed's quorum and
// tolerance, whether it is rewarded, which verifiers are approved), and refuses everything else that differs, naming
// the operation that changes it: an existing config's parameters, and a feed's spec, spec URI, tag, cadence, offset,
// source, source operator or hours. It never changes a spec (update_feed_spec), hours or source implicitly.
//
// The feed operations each change one thing: `setSource` (signed by the feed's source operator), `setSourceOperator`
// and `setHours` (by its custodian: the creator, or the config authority once rewarded; changing hours starts a new
// stats epoch), and `syncRounds` (by anyone: the rounds `sync_round_source` would sync, `SYNC_ROUNDS_PER_TX` per
// transaction, each due by its earliest window).

import {
  allDecoded,
  COLLATERAL_MINT,
  explorerTx,
  feedTag,
  fetchOracleAccount,
  oracleAccountsWhere,
  oracleIx,
  oraclePda,
  ORACLE_PROGRAM_ID,
  roundAwaitsSync,
  SYNC_ROUNDS_PER_TX,
  tokenBalance,
  type Chain,
  type Config,
  type ConfigParams,
  type Feed,
  type SendOptions,
} from "@parallax/chain";
import { formatSource, toHex, type SourceLocator } from "@parallax/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { formatHours } from "./hours";
import type { FeedPlan, Manifest } from "./manifest";

export type Step = { what: string; instructions: TransactionInstruction[]; options?: SendOptions };
export type Plan = { steps: Step[]; notes: string[]; warnings: string[]; refusals: string[] };

const emptyPlan = (): Plan => ({ steps: [], notes: [], warnings: [], refusals: [] });
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
const usdc = (base: bigint) => `${(Number(base) / 1e6).toFixed(6)} mUSDC`;
const iso = (unixSecs: bigint) => new Date(Number(unixSecs) * 1000).toISOString();

/** The fields of the params that differ, as `field: chain → manifest`. */
function paramDrift(onChain: ConfigParams, wanted: ConfigParams): string[] {
  return (Object.keys(wanted) as (keyof ConfigParams)[])
    .filter((k) => json(onChain[k]) !== json(wanted[k]))
    .map((k) => `${k}: ${json(onChain[k])} → ${json(wanted[k])}`);
}

/** How an existing feed differs from its manifest entry in what only its own operation changes. */
function feedDrift(feed: Feed, want: FeedPlan): string[] {
  const drift: string[] = [];
  const differs = (what: string, chain: string | number, wanted: string | number, how: string) => {
    if (chain !== wanted) drift.push(`${what} is ${chain}, the manifest says ${wanted} (${how})`);
  };
  const reRegister = "fixed at registration: register a feed under a new name";
  differs("spec", toHex(feed.specHash), want.specHex, "a spec change is never made implicitly: update_feed_spec");
  differs("spec URI", feed.specUri, want.specUri, "set_feed_spec_uri, by its creator");
  differs("tag", feedTag(feed), want.tag, reRegister);
  differs("cadence", feed.cadenceSecs, want.cadenceSecs, reRegister);
  differs("offset", feed.offsetSecs, want.offsetSecs, reRegister);
  differs("source", formatSource(feed.source), formatSource(want.source), "parallax-admin set-source");
  differs(
    "source operator",
    feed.sourceOperator.toBase58(),
    want.sourceOperator.toBase58(),
    "parallax-admin set-source-operator",
  );
  differs("hours", formatHours(feed.hours), formatHours(want.hours), "parallax-admin set-hours");
  differs("status", feed.status, "active", "a retired feed stays retired: register a feed under a new name");
  return drift;
}

/** Refuses unless the oracle is deployed (executable) at @parallax/chain's program id. */
async function requireDeployed(chain: Chain, plan: Plan): Promise<void> {
  const [program] = await chain.accounts([ORACLE_PROGRAM_ID]);
  if (!program?.executable) plan.refusals.push(`no oracle deployed at ${ORACLE_PROGRAM_ID.toBase58()}`);
}

export async function setupPlan(chain: Chain, signer: PublicKey, manifest: Manifest): Promise<Plan> {
  const plan = emptyPlan();
  await requireDeployed(chain, plan);
  if (plan.refusals.length > 0) return plan;
  const mint = COLLATERAL_MINT;

  // Config, reward pool and vaults ------------------------------------------------------------------------------------
  const config: Config | null = await fetchOracleAccount(chain, "config", oraclePda.config());
  if (!config) {
    plan.steps.push({
      what: `init_config (mint ${mint.toBase58()}, authority ${signer.toBase58()}): config, reward pool, stake vault, reward vault ${oraclePda.rewardVault(mint).toBase58()} and treasury; params ${json(manifest.params)}`,
      instructions: [await oracleIx.initConfig({ authority: signer, mint, params: manifest.params })],
    });
  } else {
    const drift = paramDrift(config.params, manifest.params);
    if (drift.length > 0)
      plan.refusals.push(`config params differ from the manifest (change them deliberately): ${drift.join("; ")}`);
    if (!config.mint.equals(mint))
      plan.refusals.push(`config mint is ${config.mint.toBase58()}, not the collateral ${mint.toBase58()}`);
    if (!config.authority.equals(signer))
      plan.refusals.push(`config authority is ${config.authority.toBase58()}, not the signer ${signer.toBase58()}`);
    const [vault] = await chain.accounts([oraclePda.rewardVault(mint)]);
    if (!vault) plan.refusals.push(`the config has no reward vault at ${oraclePda.rewardVault(mint).toBase58()}`);
    else plan.notes.push(`config: up to date; reward vault ${oraclePda.rewardVault(mint).toBase58()}`);
  }
  const params = manifest.params; // the config's, once the plan has run (refused otherwise)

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
        what: `register_feed ${want.name} [${want.tag}] at ${address.toBase58()}: spec ${want.specHex} (${want.specUri}), source ${formatSource(want.source)}, source operator ${want.sourceOperator.toBase58()}, hours ${formatHours(want.hours)}, cadence ${want.cadenceSecs} s + ${want.offsetSecs} s; bond ${usdc(params.feedBond)}`,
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
      const drift = feedDrift(feed, want);
      if (drift.length > 0) plan.refusals.push(`feed ${want.name}: ${drift.join("; ")}`);
      terms = { quorum: feed.quorum, tolerance: feed.tolerance };
      rewarded = feed.rewarded;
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
        what: `set_feed_rewarded ${want.name} ${want.rewarded}${want.rewarded ? " (the config authority becomes its custodian)" : ""}`,
        instructions: [await oracleIx.setFeedRewarded({ authority: signer, feed: address, rewarded: want.rewarded })],
      });
    if (feed && plan.steps.length === stepsBefore) plan.notes.push(`feed ${want.name}: up to date`);
  }
  if (bonds > 0n) {
    const balance = (await tokenBalance(chain, creatorToken)) ?? 0n;
    if (balance < bonds)
      plan.refusals.push(
        `the signer's collateral account ${creatorToken.toBase58()} holds ${usdc(balance)}; the feeds' bonds need ${usdc(bonds)}`,
      );
  }

  // Verifiers ------------------------------------------------------------------------------------------------------
  for (const verifier of manifest.verifiers) {
    const v = await fetchOracleAccount(chain, "verifier", verifier);
    if (!v) plan.refusals.push(`no Verifier account at ${verifier.toBase58()} (it registers itself first)`);
    else if (v.status === "approved") plan.notes.push(`verifier ${verifier.toBase58()}: approved`);
    else
      plan.steps.push({
        what: `approve_verifier ${verifier.toBase58()} (operator ${v.operator.toBase58()}, stake ${usdc(v.stake)})`,
        instructions: [await oracleIx.approveVerifier({ authority: signer, verifier })],
      });
  }
  return plan;
}

/** The feed named `name`, or a refusal. */
async function feedNamed(chain: Chain, name: string, plan: Plan): Promise<{ address: PublicKey; feed: Feed } | null> {
  const address = oraclePda.feed(name);
  const feed = await fetchOracleAccount(chain, "feed", address);
  if (!feed) {
    plan.refusals.push(`no feed ${name} (${address.toBase58()})`);
    return null;
  }
  return { address, feed };
}

export async function setSourcePlan(
  chain: Chain,
  signer: PublicKey,
  name: string,
  source: SourceLocator,
): Promise<Plan> {
  const plan = emptyPlan();
  const found = await feedNamed(chain, name, plan);
  if (!found) return plan;
  const { address, feed } = found;
  if (feed.status !== "active") plan.refusals.push(`feed ${name} is ${feed.status}`);
  if (!feed.sourceOperator.equals(signer))
    plan.refusals.push(`feed ${name}'s source operator is ${feed.sourceOperator.toBase58()}, not the signer`);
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
  const found = await feedNamed(chain, name, plan);
  if (!found) return plan;
  const { address, feed } = found;
  // Appointing the same operator again is how a custodian re-arms it (the signer becomes its appointer).
  if (feed.sourceOperator.equals(operator) && feed.sourceOperatorAppointer.equals(signer)) {
    plan.notes.push(`feed ${name}'s source operator is already ${operator.toBase58()}, appointed by the signer`);
    return plan;
  }
  plan.steps.push({
    what: `set_feed_source_operator ${name}: ${feed.sourceOperator.toBase58()} (appointed by ${feed.sourceOperatorAppointer.toBase58()}) → ${operator.toBase58()} (appointed by the signer, who must be the feed's custodian)`,
    instructions: [await oracleIx.setFeedSourceOperator({ authority: signer, feed: address, operator })],
  });
  return plan;
}

export async function setHoursPlan(chain: Chain, signer: PublicKey, name: string, hours: number): Promise<Plan> {
  const plan = emptyPlan();
  const found = await feedNamed(chain, name, plan);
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

export async function syncRoundsPlan(chain: Chain, name: string): Promise<Plan> {
  const plan = emptyPlan();
  const found = await feedNamed(chain, name, plan);
  if (!found) return plan;
  const { address, feed } = found;
  const now = await chain.now();
  const windows = allDecoded(await oracleAccountsWhere(chain, "round", { feed: address }))
    .filter((r) => roundAwaitsSync(r.account, feed, now))
    .map((r) => r.account.windowStart)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (windows.length === 0) plan.notes.push(`no round of ${name} awaits a sync to ${formatSource(feed.source)}`);
  for (let i = 0; i < windows.length; i += SYNC_ROUNDS_PER_TX) {
    const batch = windows.slice(i, i + SYNC_ROUNDS_PER_TX);
    plan.steps.push({
      what: `sync_round_source ${name} → ${formatSource(feed.source)}: ${batch.map(iso).join(", ")}`,
      instructions: await Promise.all(
        batch.map((windowStart) => oracleIx.syncRoundSource({ feed: address, windowStart })),
      ),
      // A round can be synced only before its window starts.
      options: { deadline: Number(batch[0]!) },
    });
  }
  return plan;
}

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
