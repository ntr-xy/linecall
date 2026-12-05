// The commands other than setup, against the oracle's and the adapter's SBF builds in LiteSVM: each changes one thing,
// refuses any signer but the one the oracle requires (the oracle agrees), and warns loudly where custody or markets
// are at stake. Also the cluster binding every command starts with, and the program check every plan starts with.

import {
  DEVNET_GENESIS_HASH,
  fetchOracleAccount,
  oracleIx,
  oraclePda,
  PMAMM_PROGRAM_ID,
  RpcChain,
  tokenBalance,
  type Chain,
  type SendOptions,
} from "@parallax/chain";
import { OracleEnv, overrideChain, PMAMM_SO, T0, TEST_PARAMS } from "@parallax/chain/testing";
import { formatSource, parseSource } from "@parallax/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { address, lamports } from "@solana/kit";
import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bindCluster, endpointHost, expectedGenesis } from "../src/cluster";
import { parseHours } from "../src/hours";
import { paramsFrom, specFrom } from "../src/manifest";
import {
  apply,
  approveVerifierPlan,
  retireFeedPlan,
  revokeVerifierPlan,
  setFeedSpecUriPlan,
  setHoursPlan,
  setRewardedPlan,
  setSourceOperatorPlan,
  setSourcePlan,
  setupPlan,
  syncRoundsPlan,
  SYNC_ALONE_WITHIN_SECS,
  updateConfigPlan,
  updateFeedSpecPlan,
  type Plan,
} from "../src/operations";
import {
  CADENCE,
  CONFIG,
  feedOf,
  FIXTURES,
  HOUR,
  jacksonWatcher,
  manifest,
  OTHER_SPEC,
  TOKYO_SPEC,
  watcher,
  whats,
} from "./support";

/** The plan with its refusals dropped: what the oracle does with a transaction the plan would not send. */
const forced = (plan: Plan): Plan => ({ ...plan, refusals: [] });
const errorName = (e: unknown) => (e as { errorName?: string }).errorName;

describe("the cluster binding", () => {
  const servers: { stop: (force: boolean) => void }[] = [];
  afterAll(() => servers.forEach((s) => s.stop(true)));
  /** A JSON-RPC endpoint serving `genesis`, its URL carrying an API key in its path and query. */
  const endpoint = (genesis: string) => {
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const { id } = (await req.json()) as { id: unknown };
        return Response.json({ jsonrpc: "2.0", id, result: genesis });
      },
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}/SECRET-PATH/?api-key=SECRET-KEY`;
  };

  test("prints each endpoint's host, never its path or query", () => {
    expect(endpointHost("https://devnet.helius-rpc.com/?api-key=SECRET")).toBe("devnet.helius-rpc.com");
    expect(endpointHost("https://x.solana-devnet.quiknode.pro/SECRET/")).toBe("x.solana-devnet.quiknode.pro");
  });

  test("expects devnet's genesis unless the manifest or --genesis names another, and refuses them disagreeing", () => {
    const other = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
    expect(expectedGenesis(undefined, undefined)).toBe(DEVNET_GENESIS_HASH);
    expect(expectedGenesis(other, undefined)).toBe(other);
    expect(expectedGenesis(undefined, other)).toBe(other);
    expect(expectedGenesis(other, other)).toBe(other);
    expect(() => expectedGenesis(DEVNET_GENESIS_HASH, other)).toThrow(/contradicts/);
    expect(() => expectedGenesis("not-a-hash!", undefined)).toThrow(/not base58/);
  });

  test("prints the hosts and the genesis, and refuses an endpoint serving another genesis", async () => {
    const bind = async (endpoints: string[]) => {
      const lines: string[] = [];
      const chain = new RpcChain({ endpoints, attempts: 1 });
      const result = await bindCluster(chain, endpoints, DEVNET_GENESIS_HASH, (l) => lines.push(l)).then(
        () => null,
        (e: Error) => e.message,
      );
      return { lines, result };
    };
    const devnet = endpoint(DEVNET_GENESIS_HASH);
    const good = await bind([devnet]);
    expect(good.result).toBeNull();
    expect(good.lines).toEqual([`rpc ${new URL(devnet).host}`, `genesis ${DEVNET_GENESIS_HASH} (every endpoint)`]);
    const mixed = await bind([devnet, endpoint("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY")]);
    expect(mixed.result).toMatch(/not the expected/);
    expect(mixed.lines).toHaveLength(1);
    for (const l of [...good.lines, ...mixed.lines]) expect(l).not.toContain("SECRET");
  });
});

describe("every command", async () => {
  // The oracle alone: no adapter deployed.
  const env = await OracleEnv.create({ markets: false });
  const me = env.admin.publicKey;
  const k = Keypair.generate().publicKey;
  const spec = specFrom(join(FIXTURES, `${TOKYO_SPEC}.json`));
  const plans = () =>
    Promise.all([
      setupPlan(env.chain, me, manifest()),
      updateConfigPlan(env.chain, me, TEST_PARAMS),
      approveVerifierPlan(env.chain, me, k),
      revokeVerifierPlan(env.chain, me, k),
      setRewardedPlan(env.chain, me, "f", true),
      updateFeedSpecPlan(env.chain, me, "f", spec, undefined),
      setFeedSpecUriPlan(env.chain, me, "f", "u"),
      retireFeedPlan(env.chain, me, "f"),
      setSourcePlan(env.chain, me, "f", parseSource("youtube:3MUS7A8OTXo")),
      setSourceOperatorPlan(env.chain, me, "f", k),
      setHoursPlan(env.chain, me, "f", 1),
      syncRoundsPlan(env.chain, "f"),
    ]);

  test("refuses unless both programs are deployed, executable, under the upgradeable loader", async () => {
    for (const plan of await plans()) {
      expect(plan.refusals).toEqual([`no pm-AMM adapter deployed at ${PMAMM_PROGRAM_ID.toBase58()}`]);
      expect(plan.steps).toEqual([]);
    }
    // An account at the adapter's id that is not a program of the upgradeable loader: not executable, or executable
    // under another owner (the BPF loader v2's programs cannot be upgraded or closed).
    const LOADER_V2 = new PublicKey("BPFLoader2111111111111111111111111111111111");
    for (const [owner, executable, data] of [
      [SystemProgram.programId, false, new Uint8Array(0)],
      [LOADER_V2, true, new Uint8Array(readFileSync(PMAMM_SO))],
    ] as const) {
      env.svm.setAccount({
        address: address(PMAMM_PROGRAM_ID.toBase58()),
        data,
        executable,
        lamports: lamports(1_000_000_000n),
        programAddress: address(owner.toBase58()),
        space: BigInt(data.length),
      });
      for (const plan of await plans())
        expect(plan.refusals).toEqual([
          `pm-AMM adapter ${PMAMM_PROGRAM_ID.toBase58()} is not a program of the upgradeable loader (owner ${owner.toBase58()}, executable ${executable})`,
        ]);
    }
  });
});

describe("the config authority's commands", async () => {
  const env = await OracleEnv.create({ markets: true, config: false });
  const me = env.admin.publicKey;
  await env.fund(me, 20_000_000n);
  await apply(env.chain, await setupPlan(env.chain, me, manifest()), env.admin, () => {});
  const stranger = Keypair.generate();
  env.chain.airdrop(stranger.publicKey, 1);

  test("update-config: the params file's changes only, by the config authority", async () => {
    const params = paramsFrom({ ...CONFIG, allocationBps: 500, maxOpenLeadSecs: 3 * HOUR });
    const refused = await updateConfigPlan(env.chain, stranger.publicKey, params);
    expect(refused.refusals).toEqual([expect.stringContaining("the config authority is")]);
    expect(errorName(await apply(env.chain, forced(refused), stranger, () => {}).catch((e) => e))).toBe(
      "notConfigAuthority",
    );
    const plan = await updateConfigPlan(env.chain, me, params);
    expect(plan.steps.map((s) => s.what)).toEqual([
      "update_config: maxOpenLeadSecs: 7200 → 10800; allocationBps: 1000 → 500",
    ]);
    await apply(env.chain, plan, env.admin, () => {});
    expect((await fetchOracleAccount(env.chain, "config", oraclePda.config()))!.params).toEqual(params);
    expect((await updateConfigPlan(env.chain, me, params)).steps).toEqual([]);
    await apply(env.chain, await updateConfigPlan(env.chain, me, TEST_PARAMS), env.admin, () => {});
  });

  test("approve-verifier and revoke-verifier: a registered Verifier account, by the config authority", async () => {
    const unknown = Keypair.generate().publicKey;
    expect((await approveVerifierPlan(env.chain, me, unknown)).refusals).toEqual([
      expect.stringContaining(`no Verifier account at ${unknown.toBase58()}`),
    ]);
    const v = await env.addVerifier({ approve: false });
    const refused = await approveVerifierPlan(env.chain, stranger.publicKey, v.verifier);
    expect(refused.refusals).toEqual([expect.stringContaining("the config authority is")]);
    expect(errorName(await apply(env.chain, forced(refused), stranger, () => {}).catch((e) => e))).toBe(
      "notConfigAuthority",
    );
    await apply(env.chain, await approveVerifierPlan(env.chain, me, v.verifier), env.admin, () => {});
    expect((await fetchOracleAccount(env.chain, "verifier", v.verifier))!.status).toBe("approved");
    expect((await approveVerifierPlan(env.chain, me, v.verifier)).steps).toEqual([]);
    const revoke = await revokeVerifierPlan(env.chain, me, v.verifier);
    expect(revoke.warnings).toEqual([expect.stringContaining("REVOKING")]);
    await apply(env.chain, revoke, env.admin, () => {});
    expect((await fetchOracleAccount(env.chain, "verifier", v.verifier))!.status).toBe("revoked");
  });

  test("set-rewarded false: warns loudly that custody returns to the creator; true hands it back", async () => {
    const off = await setRewardedPlan(env.chain, me, "tokyo-yasukuni", false);
    expect(off.warnings).toEqual([
      expect.stringContaining(
        `UN-REWARDING tokyo-yasukuni RETURNS ITS CUSTODY TO ITS CREATOR ${me.toBase58()}: from then on the creator alone can change its spec or hours or retire it`,
      ),
    ]);
    expect(off.warnings[0]).toContain("0 unresolved market(s) follow it now");
    const refused = await setRewardedPlan(env.chain, stranger.publicKey, "tokyo-yasukuni", false);
    expect(refused.refusals).toEqual([expect.stringContaining("the config authority is")]);
    await apply(env.chain, off, env.admin, () => {});
    expect((await feedOf(env, "tokyo-yasukuni"))!.rewarded).toBe(false);
    const on = await setRewardedPlan(env.chain, me, "tokyo-yasukuni", true);
    expect(on.warnings).toEqual([]);
    await apply(env.chain, on, env.admin, () => {});
    expect((await feedOf(env, "tokyo-yasukuni"))!.rewarded).toBe(true);
    expect((await setRewardedPlan(env.chain, me, "tokyo-yasukuni", true)).steps).toEqual([]);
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

  test("sync-rounds: every round opened before the change and not started, earliest first, each due by its first window", async () => {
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
    // A round whose window starts within SYNC_ALONE_WITHIN_SECS goes alone.
    env.chain.setTime(windows[1]! - SYNC_ALONE_WITHIN_SECS + 1);
    expect((await syncRoundsPlan(env.chain, "tokyo-yasukuni")).steps.map((s) => s.instructions.length)).toEqual([
      1,
      windows.length - 2,
    ]);
    env.chain.setTime(T0 + CADENCE); // the first window has started: its round keeps its source
    const plan = await syncRoundsPlan(env.chain, "tokyo-yasukuni");
    expect(plan.steps.map((s) => s.instructions.length)).toEqual([windows.length - 1]);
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

  test("set-source-operator: only the custodian (the oracle agrees)", async () => {
    const next = Keypair.generate().publicKey;
    // The tokyo feed is rewarded: its custodian is the config authority.
    const byWatcher = await setSourceOperatorPlan(env.chain, watcher.publicKey, "tokyo-yasukuni", next);
    expect(byWatcher.refusals).toEqual([
      expect.stringContaining("feed tokyo-yasukuni's custodian (the config authority: it is rewarded)"),
    ]);
    expect(errorName(await apply(env.chain, forced(byWatcher), watcher, () => {}).catch((e) => e))).toBe(
      "notCustodian",
    );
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

  test("update-feed-spec: by the custodian, warning of the new stats epoch and of open markets pushed to NO", async () => {
    const spec = specFrom(join(FIXTURES, `${OTHER_SPEC}.json`));
    const refused = await updateFeedSpecPlan(env.chain, watcher.publicKey, "tokyo-yasukuni", spec, undefined);
    expect(refused.refusals).toEqual([expect.stringContaining("custodian")]);
    expect(errorName(await apply(env.chain, forced(refused), watcher, () => {}).catch((e) => e))).toBe("notCustodian");
    const before = (await feedOf(env, "tokyo-yasukuni"))!;
    const plan = await updateFeedSpecPlan(env.chain, me, "tokyo-yasukuni", spec, undefined);
    expect(plan.warnings).toEqual([
      expect.stringContaining(`A NEW SPEC FOR tokyo-yasukuni STARTS A NEW STATS EPOCH (${before.statsEpoch} →`),
      expect.stringContaining("OPEN MARKETS ON THE OLD SPEC ARE PUSHED TO NO (architecture §12"),
    ]);
    await apply(env.chain, plan, env.admin, () => {});
    const after = (await feedOf(env, "tokyo-yasukuni"))!;
    expect([Buffer.from(after.specHash).toString("hex"), after.specUri, after.statsEpoch]).toEqual([
      OTHER_SPEC,
      `specs/${OTHER_SPEC}.json`,
      before.statsEpoch + 1,
    ]);
    expect((await updateFeedSpecPlan(env.chain, me, "tokyo-yasukuni", spec, undefined)).steps).toEqual([]);
  });

  test("set-feed-spec-uri: by the creator only", async () => {
    const refused = await setFeedSpecUriPlan(env.chain, watcher.publicKey, "jackson", "https://example.org/s.json");
    expect(refused.refusals).toEqual([expect.stringContaining("feed jackson's creator is")]);
    expect(errorName(await apply(env.chain, forced(refused), watcher, () => {}).catch((e) => e))).toBe(
      "notFeedCreator",
    );
    await apply(
      env.chain,
      await setFeedSpecUriPlan(env.chain, me, "jackson", "https://example.org/s.json"),
      env.admin,
      () => {},
    );
    expect((await feedOf(env, "jackson"))!.specUri).toBe("https://example.org/s.json");
  });

  test("retire-feed: by the custodian, warning loudly; the bond goes back to the creator", async () => {
    const refused = await retireFeedPlan(env.chain, watcher.publicKey, "jackson");
    expect(refused.refusals).toEqual([expect.stringContaining("custodian")]);
    const plan = await retireFeedPlan(env.chain, me, "jackson");
    expect(plan.warnings).toEqual([expect.stringContaining("RETIRING jackson CANNOT BE UNDONE")]);
    const creatorToken = getAssociatedTokenAddressSync(env.mint, me);
    const balance = (await tokenBalance(env.chain, creatorToken))!;
    await apply(env.chain, plan, env.admin, () => {});
    expect((await feedOf(env, "jackson"))!.status).toBe("retired");
    expect(await tokenBalance(env.chain, creatorToken)).toBe(balance + TEST_PARAMS.feedBond);
    expect((await retireFeedPlan(env.chain, me, "jackson")).refusals).toEqual(["feed jackson is retired"]);
  });

  test("set-source refuses a stale source operator, naming set-source-operator (the oracle agrees)", async () => {
    // Un-rewarding hands custody to the creator; it is the config authority here, so re-appoint a third key first.
    const third = Keypair.generate();
    env.chain.airdrop(third.publicKey, 1);
    await apply(
      env.chain,
      await setSourceOperatorPlan(env.chain, me, "tokyo-yasukuni", third.publicKey),
      env.admin,
      () => {},
    );
    const feed = (await feedOf(env, "tokyo-yasukuni"))!;
    expect(feed.sourceOperatorAppointer.equals(me)).toBe(true);
    // A new config authority makes the appointer stale.
    const next = Keypair.generate();
    env.chain.airdrop(next.publicKey, 1);
    await env.chain.send(
      [await oracleIx.proposeAuthority({ authority: me, newAuthority: next.publicKey })],
      [env.admin],
    );
    await env.chain.send([await oracleIx.acceptAuthority({ newAuthority: next.publicKey })], [next]);
    const plan = await setSourcePlan(env.chain, third.publicKey, "tokyo-yasukuni", moved);
    expect(plan.refusals).toEqual([
      expect.stringContaining("parallax-admin set-source-operator tokyo-yasukuni <pubkey>"),
    ]);
    expect(errorName(await apply(env.chain, forced(plan), third, () => {}).catch((e) => e))).toBe(
      "staleSourceOperator",
    );
  });
});
