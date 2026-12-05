// Every admin command's plan and transactions against the oracle's SBF build in LiteSVM, from a fresh deployment (no
// config): setup converges and is then idempotent, refuses what it must not change, and approves verifiers; the feed
// operations change one thing each, signed by whom the oracle requires.

import {
  ALL_HOURS,
  fetchOracleAccount,
  oraclePda,
  SYNC_ROUNDS_PER_TX,
  type Chain,
  type ConfigParams,
  type SendOptions,
} from "@parallax/chain";
import { OracleEnv, overrideChain, T0, TEST_PARAMS } from "@parallax/chain/testing";
import { formatSource, parseSource } from "@parallax/core";
import { Keypair } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseHours } from "../src/hours";
import { manifestFrom, type Manifest } from "../src/manifest";
import {
  apply,
  setHoursPlan,
  setSourceOperatorPlan,
  setSourcePlan,
  setupPlan,
  syncRoundsPlan,
  type Plan,
} from "../src/operations";

const FIXTURES = join(import.meta.dir, "fixtures");
const TOKYO_SPEC = "d69b31465d76d6add3681e08de573545d72a1c725cc40a0b278ab421e733f8aa";
const OTHER_SPEC = "59087726df9770ef2ddc324782b28edc11d90da0502eee3d7a0df561800956d9";
const HOUR = 3600;
const CADENCE = 900;

const watcher = Keypair.generate();
const jacksonWatcher = Keypair.generate();

/** TEST_PARAMS as the manifest writes them. */
const CONFIG = {
  minStakeUsdc: "50",
  feedBondUsdc: "10",
  slashAmountUsdc: "5",
  quorum: 2,
  tolerance: { abs: 2, bps: 300 },
  phases: { observeSecs: 90, commitSecs: 480, revealSecs: 120 },
  roundRetentionSecs: 12 * HOUR,
  maxOpenLeadSecs: 2 * HOUR,
  allocationBps: 1000,
};

const manifestValue = (patch: { tokyo?: object; config?: object; verifiers?: string[] } = {}) => ({
  config: { ...CONFIG, ...patch.config },
  feeds: [
    {
      name: "tokyo-yasukuni",
      tag: "yasukuni",
      spec: `${TOKYO_SPEC}.json`,
      source: "youtube:ErHJBXTmm2Q",
      sourceOperator: watcher.publicKey.toBase58(),
      hours: "all",
      cadenceSecs: CADENCE,
      offsetSecs: 0,
      quorum: 3,
      tolerance: { abs: 1, bps: 200 },
      rewarded: true,
      ...patch.tokyo,
    },
    {
      name: "jackson",
      tag: "jackson",
      spec: `${OTHER_SPEC}.json`,
      source: "youtube:3MUS7A8OTXo",
      sourceOperator: jacksonWatcher.publicKey.toBase58(),
      hours: "13-1",
      cadenceSecs: CADENCE,
      offsetSecs: 300,
      quorum: 2,
      tolerance: { abs: 2, bps: 300 },
      rewarded: false,
    },
  ],
  verifiers: patch.verifiers ?? [],
});
const manifest = (patch: Parameters<typeof manifestValue>[0] = {}): Manifest =>
  manifestFrom(manifestValue(patch), FIXTURES);

const whats = (plan: Plan) => plan.steps.map((s) => s.what.split(" ")[0]);
const feedOf = (env: OracleEnv, name: string) => fetchOracleAccount(env.chain, "feed", oraclePda.feed(name));

describe("the manifest", () => {
  test("names each spec by its hash, matches its platform, and reads hours as hours or a mask", () => {
    const m = manifest();
    expect(m.params).toEqual(TEST_PARAMS satisfies ConfigParams);
    expect(m.feeds.map((f) => [f.specHex, f.specUri, formatSource(f.source), f.hours])).toEqual([
      [TOKYO_SPEC, `specs/${TOKYO_SPEC}.json`, "youtube:ErHJBXTmm2Q", ALL_HOURS],
      [OTHER_SPEC, `specs/${OTHER_SPEC}.json`, "youtube:3MUS7A8OTXo", parseHours("13-1")],
    ]);
    expect(manifest({ tokyo: { hours: "0xffffff" } }).feeds[0]!.hours).toBe(ALL_HOURS);
    expect(manifest({ tokyo: { hours: "8-17,22" } }).feeds[0]!.hours).toBe(parseHours("8-17,22"));
    expect(() => manifest({ tokyo: { hours: "25" } })).toThrow();
    expect(() => manifest({ tokyo: { source: "youtube:short" } })).toThrow();
    expect(() => manifest({ config: { feedBondUsdc: "10.0000001" } })).toThrow();
  });
});

describe("manifest hours", () => {
  test("a decimal string is an hour, a 0x string a mask", () => {
    expect(manifest({ tokyo: { hours: "12" } }).feeds[0]!.hours).toBe(1 << 12);
    expect(manifest({ tokyo: { hours: "0x3" } }).feeds[0]!.hours).toBe(3);
  });

  test("a JSON number is refused with a message saying to write a string", () => {
    for (const hours of [12, 0xffffff, 3])
      expect(() => manifest({ tokyo: { hours } })).toThrow(
        /feeds\.0\.hours: hours must be a string \("12" for UTC hour 12/,
      );
  });
});

describe("setup on a fresh deployment", async () => {
  const env = await OracleEnv.create({ markets: true, config: false });
  const me = env.admin.publicKey;
  const run = async (plan: Plan) => apply(env.chain, plan, env.admin, () => {});

  test("refuses while the signer cannot pay the feeds' bonds, and sends nothing in a dry run", async () => {
    const plan = await setupPlan(env.chain, me, manifest());
    expect(plan.refusals).toEqual([expect.stringContaining("bonds need 20.000000 mUSDC")]);
    expect(run(plan)).rejects.toThrow(/refusals/);
    expect(await fetchOracleAccount(env.chain, "config", oraclePda.config())).toBeNull();
  });

  test("creates the config and the feeds, sets their terms and vets the rewarded one; then has nothing to do", async () => {
    await env.fund(me, 20_000_000n);
    const plan = await setupPlan(env.chain, me, manifest());
    expect(plan.refusals).toEqual([]);
    expect(whats(plan)).toEqual([
      "init_config",
      "register_feed",
      "update_feed_terms",
      "set_feed_rewarded",
      "register_feed",
    ]);
    await run(plan);
    const config = (await fetchOracleAccount(env.chain, "config", oraclePda.config()))!;
    expect([config.params, config.authority.toBase58()]).toEqual([TEST_PARAMS, me.toBase58()]);
    expect(await env.chain.accounts([oraclePda.rewardVault(env.mint)])).not.toEqual([null]);
    const tokyo = (await feedOf(env, "tokyo-yasukuni"))!;
    expect(tokyo).toMatchObject({
      specUri: `specs/${TOKYO_SPEC}.json`,
      cadenceSecs: CADENCE,
      offsetSecs: 0,
      hours: ALL_HOURS,
      quorum: 3,
      tolerance: { abs: 1, bps: 200 },
      rewarded: true,
      status: "active",
    });
    expect(Buffer.from(tokyo.specHash).toString("hex")).toBe(TOKYO_SPEC);
    expect([formatSource(tokyo.source), tokyo.sourceOperator.toBase58()]).toEqual([
      "youtube:ErHJBXTmm2Q",
      watcher.publicKey.toBase58(),
    ]);
    const jackson = (await feedOf(env, "jackson"))!;
    expect(jackson).toMatchObject({ hours: parseHours("13-1"), offsetSecs: 300, quorum: 2, rewarded: false });
    const again = await setupPlan(env.chain, me, manifest());
    expect([again.steps, again.refusals]).toEqual([[], []]);
  });

  test("refuses, and never sends, a change to the config's params or to a feed's spec, source or hours", async () => {
    const plan = await setupPlan(
      env.chain,
      me,
      manifest({
        config: { allocationBps: 500 },
        tokyo: { spec: `${OTHER_SPEC}.json`, source: "youtube:3MUS7A8OTXo", hours: "0-11" },
      }),
    );
    expect(plan.steps).toEqual([]);
    expect(plan.refusals).toEqual([
      expect.stringContaining("allocationBps: 1000 → 500"),
      expect.stringMatching(/spec is .*update_feed_spec.*source is .*set-source.*hours is all.*set-hours/),
    ]);
  });

  test("converges terms and vetting, and approves the listed verifiers once registered", async () => {
    const pending = await env.addVerifier({ approve: false });
    const unknown = Keypair.generate().publicKey;
    const refused = await setupPlan(env.chain, me, manifest({ verifiers: [unknown.toBase58()] }));
    expect(refused.refusals).toEqual([expect.stringContaining(`no Verifier account at ${unknown.toBase58()}`)]);
    const plan = await setupPlan(
      env.chain,
      me,
      manifest({ tokyo: { quorum: 2, rewarded: false }, verifiers: [pending.verifier.toBase58()] }),
    );
    expect(whats(plan)).toEqual(["update_feed_terms", "set_feed_rewarded", "approve_verifier"]);
    await run(plan);
    expect((await fetchOracleAccount(env.chain, "verifier", pending.verifier))!.status).toBe("approved");
    expect(await feedOf(env, "tokyo-yasukuni")).toMatchObject({ quorum: 2, rewarded: false });
    // Back to the manifest as reviewed.
    await run(await setupPlan(env.chain, me, manifest({ verifiers: [pending.verifier.toBase58()] })));
    const again = await setupPlan(env.chain, me, manifest({ verifiers: [pending.verifier.toBase58()] }));
    expect([again.steps, again.refusals]).toEqual([[], []]);
  });
});

describe("feed operations", async () => {
  const env = await OracleEnv.create({ markets: true, config: false });
  const me = env.admin.publicKey;
  await env.fund(me, 20_000_000n);
  await apply(env.chain, await setupPlan(env.chain, me, manifest()), env.admin, () => {});
  for (const k of [watcher, jacksonWatcher]) env.chain.airdrop(k.publicKey, 1);
  const tokyo = oraclePda.feed("tokyo-yasukuni");
  const moved = parseSource("youtube:3MUS7A8OTXo");

  test("set-source: only the feed's source operator, and only to another source", async () => {
    expect((await setSourcePlan(env.chain, me, "tokyo-yasukuni", moved)).refusals).toEqual([
      expect.stringContaining("source operator"),
    ]);
    expect((await setSourcePlan(env.chain, me, "nowhere", moved)).refusals).toEqual([
      expect.stringContaining("no feed nowhere"),
    ]);
    const plan = await setSourcePlan(env.chain, watcher.publicKey, "tokyo-yasukuni", moved);
    expect(whats(plan)).toEqual(["set_feed_source"]);
    await apply(env.chain, plan, watcher, () => {});
    expect(formatSource((await feedOf(env, "tokyo-yasukuni"))!.source)).toBe(formatSource(moved));
    expect((await setSourcePlan(env.chain, watcher.publicKey, "tokyo-yasukuni", moved)).steps).toEqual([]);
  });

  test("sync-rounds: every round opened before the change and not started, a batch per transaction, due by its first window", async () => {
    // Rounds opened under the earlier source, then the source moves back.
    const windows = Array.from({ length: (2 * HOUR) / CADENCE }, (_, i) => T0 + (i + 1) * CADENCE);
    for (const w of windows) await env.openRound(tokyo, w);
    const back = parseSource("youtube:ErHJBXTmm2Q");
    await apply(
      env.chain,
      await setSourcePlan(env.chain, watcher.publicKey, "tokyo-yasukuni", back),
      watcher,
      () => {},
    );
    env.chain.setTime(T0 + CADENCE); // the first window has started: its round keeps its source
    const plan = await syncRoundsPlan(env.chain, "tokyo-yasukuni");
    expect(plan.steps.map((s) => s.instructions.length)).toEqual([windows.length - 1]);
    expect(windows.length - 1).toBeLessThanOrEqual(SYNC_ROUNDS_PER_TX);
    const deadlines: (SendOptions | undefined)[] = [];
    const recording: Chain = overrideChain(env.chain, {
      send: (ixs, signers, options) => {
        deadlines.push(options);
        return env.chain.send(ixs, signers, options);
      },
    });
    const anyone = Keypair.generate();
    env.chain.airdrop(anyone.publicKey, 1);
    await apply(recording, plan, anyone, () => {});
    expect(deadlines).toEqual([{ deadline: windows[1]! }]);
    const sources = await Promise.all(
      windows.map(async (w) =>
        formatSource((await fetchOracleAccount(env.chain, "round", oraclePda.round(tokyo, w)))!.source),
      ),
    );
    expect(sources).toEqual([formatSource(moved), ...windows.slice(1).map(() => formatSource(back))]);
    expect((await syncRoundsPlan(env.chain, "tokyo-yasukuni")).steps).toEqual([]);
  });

  test("set-source-operator: sent as planned, and the oracle refuses anyone but the custodian", async () => {
    const next = Keypair.generate().publicKey;
    // The tokyo feed is rewarded: its custodian is the config authority.
    const byWatcher = await setSourceOperatorPlan(env.chain, watcher.publicKey, "tokyo-yasukuni", next);
    const refused = await apply(env.chain, byWatcher, watcher, () => {}).catch((e) => e);
    expect((refused as { errorName?: string }).errorName).toBe("notCustodian");
    const plan = await setSourceOperatorPlan(env.chain, me, "tokyo-yasukuni", next);
    expect(whats(plan)).toEqual(["set_feed_source_operator"]);
    await apply(env.chain, plan, env.admin, () => {});
    expect(await feedOf(env, "tokyo-yasukuni")).toMatchObject({ sourceOperator: next, sourceOperatorAppointer: me });
    expect((await setSourceOperatorPlan(env.chain, me, "tokyo-yasukuni", next)).steps).toEqual([]);
  });

  test("set-hours: warns that a new stats epoch starts, and starts it", async () => {
    const before = (await feedOf(env, "jackson"))!;
    const plan = await setHoursPlan(env.chain, me, "jackson", parseHours("12-2"));
    expect(plan.warnings).toEqual([expect.stringContaining("STARTS A NEW STATS EPOCH")]);
    expect(whats(plan)).toEqual(["set_feed_hours"]);
    await apply(env.chain, plan, env.admin, () => {});
    expect(await feedOf(env, "jackson")).toMatchObject({
      hours: parseHours("12-2"),
      statsEpoch: before.statsEpoch + 1,
    });
    const again = await setHoursPlan(env.chain, me, "jackson", parseHours("12-2"));
    expect([again.steps, again.warnings]).toEqual([[], []]);
  });
});
