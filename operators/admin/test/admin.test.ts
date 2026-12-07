// The manifest, and setup's plans and transactions against the oracle's and the adapter's SBF builds in LiteSVM, from a
// fresh deployment (no config): setup converges and is then idempotent, lists unregistered verifiers as pending
// approvals, refuses what it must not change (naming the command that does), leaves the source to its operator, and
// checks custody: a feed created by another key, a stale source operator, un-rewarding. commands.test.ts covers the
// other commands.

import { ALL_HOURS, fetchOracleAccount, oracleIx, oraclePda, type ConfigParams } from "@parallax/chain";
import { OracleEnv, TEST_PARAMS } from "@parallax/chain/testing";
import { formatSource, parseSource } from "@parallax/core";
import { Keypair } from "@solana/web3.js";
import { describe, expect, test } from "bun:test";
import { parseHours } from "../src/hours";
import { apply, approveVerifierPlan, revokeVerifierPlan, setupPlan, type Plan } from "../src/operations";
import { CADENCE, feedOf, manifest, OTHER_SPEC, TOKYO_SPEC, watcher, whats } from "./support";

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
  const later = Keypair.generate().publicKey;

  test("refuses while the signer cannot pay the feeds' bonds, and sends nothing in a dry run", async () => {
    const plan = await setupPlan(env.chain, me, manifest());
    expect(plan.refusals).toEqual([expect.stringContaining("bonds need 20.000000 mUSDC")]);
    expect(run(plan)).rejects.toThrow(/refusals/);
    expect(await fetchOracleAccount(env.chain, "config", oraclePda.config())).toBeNull();
  });

  test("creates the config and the feeds, sets their terms and vets the rewarded one; then has nothing to do", async () => {
    await env.fund(me, 20_000_000n);
    // A verifier not registered yet is a pending approval, not a refusal.
    const plan = await setupPlan(env.chain, me, manifest({ verifiers: [later.toBase58()] }));
    expect(plan.refusals).toEqual([]);
    expect(plan.notes).toContainEqual(
      `pending approval: verifier ${later.toBase58()} has not registered yet; once it has: parallax-admin approve-verifier ${later.toBase58()}`,
    );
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
    expect([again.steps, again.refusals, again.warnings]).toEqual([[], [], []]);
  });

  test("refuses, and never sends, a change to the config's params or to a feed's spec or hours, naming the command", async () => {
    const plan = await setupPlan(
      env.chain,
      me,
      manifest({ config: { allocationBps: 500 }, tokyo: { spec: `${OTHER_SPEC}.json`, hours: "0-11" } }),
    );
    expect(plan.steps).toEqual([]);
    expect(plan.refusals).toEqual([
      expect.stringMatching(/allocationBps: 1000 → 500.*parallax-admin update-config <params\.json>/),
      expect.stringMatching(
        /spec is .*parallax-admin update-feed-spec tokyo-yasukuni <spec\.json>.*hours is all.*parallax-admin set-hours tokyo-yasukuni/,
      ),
    ]);
  });

  test("leaves a source that differs to its source operator, with a note", async () => {
    const plan = await setupPlan(env.chain, me, manifest({ tokyo: { source: "youtube:3MUS7A8OTXo" } }));
    expect([plan.steps, plan.refusals]).toEqual([[], []]);
    expect(plan.notes).toContainEqual(
      expect.stringContaining(
        "feed tokyo-yasukuni reads youtube:ErHJBXTmm2Q, the manifest says youtube:3MUS7A8OTXo: its source operator manages the source (parallax-admin set-source",
      ),
    );
  });

  test("converges terms and vetting, warns before un-rewarding, and approves the listed verifiers once registered", async () => {
    const pending = await env.addVerifier({ approve: false });
    const plan = await setupPlan(
      env.chain,
      me,
      manifest({ tokyo: { quorum: 2, rewarded: false }, verifiers: [pending.verifier.toBase58()] }),
    );
    expect(plan.refusals).toEqual([]);
    expect(plan.warnings).toEqual([
      expect.stringContaining("UN-REWARDING tokyo-yasukuni RETURNS ITS CUSTODY TO ITS CREATOR"),
    ]);
    expect(whats(plan)).toEqual(["update_feed_terms", "set_feed_rewarded", "approve_verifier"]);
    await run(plan);
    expect((await fetchOracleAccount(env.chain, "verifier", pending.verifier))!.status).toBe("approved");
    expect(await feedOf(env, "tokyo-yasukuni")).toMatchObject({ quorum: 2, rewarded: false });
    // Back to the manifest as reviewed.
    await run(await setupPlan(env.chain, me, manifest({ verifiers: [pending.verifier.toBase58()] })));
    const again = await setupPlan(env.chain, me, manifest({ verifiers: [pending.verifier.toBase58()] }));
    expect([again.steps, again.refusals]).toEqual([[], []]);
  });

  test("refuses to re-admit a listed verifier that was revoked; approve-verifier re-admits it explicitly", async () => {
    const v = await env.addVerifier();
    const listed = manifest({ verifiers: [v.verifier.toBase58()] });
    await run(await revokeVerifierPlan(env.chain, me, v.verifier));
    const plan = await setupPlan(env.chain, me, listed);
    expect(plan.steps).toEqual([]);
    expect(plan.refusals).toEqual([
      expect.stringContaining(
        `verifier ${v.verifier.toBase58()} was revoked; setup does not re-admit it: drop it from the manifest, or re-admit it deliberately with parallax-admin approve-verifier ${v.verifier.toBase58()}`,
      ),
    ]);
    await run(await approveVerifierPlan(env.chain, me, v.verifier));
    expect((await fetchOracleAccount(env.chain, "verifier", v.verifier))!.status).toBe("approved");
    const again = await setupPlan(env.chain, me, listed);
    expect([again.steps, again.refusals]).toEqual([[], []]);
  });
});

describe("setup's custody checks", async () => {
  const env = await OracleEnv.create({ markets: true, config: false });
  const me = env.admin.publicKey;
  await env.fund(me, 20_000_000n);
  await apply(env.chain, await setupPlan(env.chain, me, manifest()), env.admin, () => {});

  test("refuses a feed another key registered", async () => {
    const other = Keypair.generate().publicKey;
    const plan = await setupPlan(env.chain, other, manifest());
    expect(plan.steps).toEqual([]);
    for (const name of ["tokyo-yasukuni", "jackson"])
      expect(plan.refusals).toContainEqual(
        expect.stringContaining(
          `feed ${name} (${oraclePda.feed(name).toBase58()}) was registered by ${me.toBase58()}, not the signer`,
        ),
      );
  });

  test("reports a source operator whose appointer is no longer the custodian, naming set-source-operator", async () => {
    // A new config authority: the rewarded feed's custodian changes, and the operator the old one appointed is stale.
    const next = Keypair.generate();
    env.chain.airdrop(next.publicKey, 1);
    await env.chain.send(
      [await oracleIx.proposeAuthority({ authority: me, newAuthority: next.publicKey })],
      [env.admin],
    );
    await env.chain.send([await oracleIx.acceptAuthority({ newAuthority: next.publicKey })], [next]);
    const stale = (await setupPlan(env.chain, me, manifest())).refusals.filter((r) => r.includes("is stale"));
    expect(stale).toEqual([
      expect.stringContaining(
        `feed tokyo-yasukuni: source operator ${watcher.publicKey.toBase58()} is stale: appointed by ${me.toBase58()}, not the feed's custodian ${next.publicKey.toBase58()}`,
      ),
    ]);
    expect(stale[0]).toContain("parallax-admin set-source-operator tokyo-yasukuni <pubkey>");
    // The oracle agrees: the operator can no longer change the source.
    env.chain.airdrop(watcher.publicKey, 1);
    const refused = await env.chain
      .send(
        [
          await oracleIx.setFeedSource({
            operator: watcher.publicKey,
            feed: oraclePda.feed("tokyo-yasukuni"),
            source: parseSource("youtube:3MUS7A8OTXo"),
          }),
        ],
        [watcher],
      )
      .catch((e) => e);
    expect((refused as { errorName?: string }).errorName).toBe("staleSourceOperator");
  });
});
