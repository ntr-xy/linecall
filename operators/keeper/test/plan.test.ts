// The planner on snapshots read from LiteSVM and then altered the way a lagging RPC node or an empty wallet would
// alter them; the keeper's refusal handling and period fallback; the pause list, configuration paths and status file.

import { overrideChain, T0 } from "@parallax/chain/testing";
import { ALL_HOURS, oraclePda, PMAMM_PROGRAM_ID, ProgramError, type Feed } from "@parallax/chain";
import { parseSource } from "@parallax/core";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, readPauseList } from "../src/config";
import { eligibilityState } from "../src/keeper";
import { periodOf, plan, type Action, type Policy } from "../src/plan";
import { readSnapshot, type Snapshot } from "../src/snapshot";
import { StatusBook, type Status } from "../src/status";
import { FEED, harness, liveWindows, round, roundSide, verify, type Harness } from "./helpers";

const USDC = 1_000_000n;
const HOUR = 3600;
const HISTORY = [35n, 57n, 41n, 47n, 52n, 38n, 44n, 49n, 40n, 46n, 43n, 50n];
const MARKETS = {
  reserveSol: 1,
  alerts: { lowSol: 2 }, // above the reserve, as the configuration requires
  lateOpensPerTick: 0,
  markets: { windowEverySecs: HOUR, minLeadSecs: 900, seedUsdc: "50", costSol: 0.03 },
};

async function marketHarness(history: readonly bigint[] | ((hour: number) => readonly bigint[]) = HISTORY) {
  const h = await harness({ markets: true, config: MARKETS });
  await h.env.setFeedRewarded(h.feed);
  await h.env.recordHistory(h.feed, history);
  await h.env.fund(h.payer.publicKey, 1000n * USDC);
  return h;
}

/** The snapshot with the served feed's account altered as given (as a later read would show it). */
function withFeed(s: Snapshot, patch: Partial<Feed>): Snapshot {
  const served = s.served.map((x) => (x.feed ? { ...x, feed: { ...x.feed, ...patch } } : x));
  const feeds = new Map(s.feeds);
  for (const x of served) if (x.feed) feeds.set(x.address.toBase58(), x.feed);
  return { ...s, served, feeds };
}

const snapshotOf = (h: Harness) =>
  readSnapshot(h.env.chain, {
    feedNames: h.config.feeds,
    keeper: h.payer.publicKey,
  });
const policyOf = (h: Harness): Policy => ({
  config: h.config,
  keeper: h.payer.publicKey,
  paused: new Set(),
  refused: () => false,
});
const opensOf = (actions: Action[]) => actions.filter((a) => a.kind === "openMarket");
/**
 * The keeper over a chain whose programs refuse market opens on the windows `refuses` names: a refusal its plan cannot
 * foresee (it already skips what the oracle's eligibility refuses on the state it read), as on a feed that changed
 * after the keeper's snapshot. open_market's fourth account is the round, which names the window.
 */
function refusingOpens(h: Harness, refuses: (windowStart: number) => boolean) {
  const windowOf = new Map<string, number>();
  for (let w = T0; w < T0 + 6 * HOUR; w += 600) windowOf.set(oraclePda.round(h.feed, w).toBase58(), w);
  return h.keeper(
    overrideChain(h.env.chain, {
      send: async (ixs, signers, options) => {
        const open = ixs.find((ix) => ix.programId.equals(PMAMM_PROGRAM_ID));
        const w = open && windowOf.get(open.keys[3]!.pubkey.toBase58());
        if (w !== undefined && refuses(w))
          throw new ProgramError(PMAMM_PROGRAM_ID, 2, 6000, "ineligibleHourHistory", []);
        return h.env.chain.send(ixs, signers, options);
      },
    }),
  );
}

const startsOf = (actions: Action[]) => actions.flatMap((a) => (a.kind === "openMarket" ? [a.windowStart] : []));

describe("periods", () => {
  test("are UTC-aligned, negative times included", () => {
    expect([0n, 3599n, 3600n, -1n, -3600n, -3601n].map((w) => periodOf(w, 3600n))).toEqual([0n, 0n, 1n, -1n, -1n, -2n]);
  });
});

describe("planning on an altered snapshot", async () => {
  const h = await marketHarness();
  const { env } = h;
  const keeper = h.keeper();
  await keeper.tick();
  const policy = policyOf(h);

  test("a market is planned on each period that has not started, when the wallet can pay for it", async () => {
    const s = await snapshotOf(h);
    expect(startsOf(plan(s, policy).actions)).toEqual([BigInt(T0 + HOUR), BigInt(T0 + 2 * HOUR)]);
  });

  test("markets keep the SOL reserve after the tick's own spending", async () => {
    const s = await snapshotOf(h);
    const { reserveSol } = h.config;
    const { costSol } = h.config.markets;
    const fee = 5_000n;
    // Exactly enough for both markets and their fees on top of the reserve: both open.
    const exact = { ...s, wallet: { ...s.wallet, lamports: reserveSol + 2n * (costSol + fee) } };
    expect(opensOf(plan(exact, policy).actions).length).toBe(2);
    // One lamport less: only one.
    const short = { ...s, wallet: { ...s.wallet, lamports: reserveSol + 2n * (costSol + fee) - 1n } };
    expect(opensOf(plan(short, policy).actions).length).toBe(1);
    // Rounds to open this tick come first: their rent and fees count against the reserve.
    const rs = roundSide(s);
    const fewer = { ...s, rounds: { ...rs, rounds: rs.rounds.slice(0, -1) } };
    const rent = BigInt(rs.rounds[0]!.lamports);
    const withRound = { ...fewer, wallet: { ...s.wallet, lamports: reserveSol + 2n * (costSol + fee) + rent } };
    expect(plan(withRound, policy).actions.filter((a) => a.kind === "openRound").length).toBe(1);
    expect(opensOf(plan(withRound, policy).actions).length).toBe(1);
    const dry = { ...s, wallet: { ...s.wallet, usdc: h.config.markets.seedUsdc * 2n - 1n } };
    expect(opensOf(plan(dry, policy).actions).length).toBe(1);
  });

  test("no market on a paused feed, an unrewarded or inactive one, or a round the programs refused", async () => {
    const s = await snapshotOf(h);
    const none = (p: Policy, snap = s) => opensOf(plan(snap, p).actions);
    expect(none({ ...policy, paused: new Set([FEED]) })).toEqual([]);
    expect(none({ ...policy, refused: () => true })).toEqual([]);
    const alter = (f: object) => ({ ...s, served: s.served.map((x) => ({ ...x, feed: { ...x.feed!, ...f } })) });
    expect(none(policy, alter({ rewarded: false }))).toEqual([]);
    expect(none(policy, alter({ status: "retired" }))).toEqual([]);
    expect(plan(alter({ status: "retired" }), policy).actions.filter((a) => a.kind === "openRound")).toEqual([]);
  });

  test("a market opens only on a pending round at least minLeadSecs ahead, else on the period's next window", async () => {
    const s = await snapshotOf(h);
    const tenOClock = BigInt(T0 + HOUR);
    // 10:00's round already settled (as on a feed retired after opening it): the period moves on to 10:10.
    const rs = roundSide(s);
    const settled = {
      ...s,
      rounds: {
        ...rs,
        rounds: rs.rounds.map((r) =>
          r.round.windowStart === tenOClock
            ? { ...r, round: { ...r.round, result: { ...r.round.result, tag: 2, reason: 5 } } }
            : r,
        ),
      },
    };
    expect(startsOf(plan(settled, policy).actions)[0]).toBe(tenOClock + 600n);
    // Ten minutes before 10:00 (its period has not started), 10:00 is closer than minLeadSecs: 10:10 it is.
    const close = { ...s, now: T0 + HOUR - 600 };
    expect(startsOf(plan(close, policy).actions)[0]).toBe(tenOClock + 600n);
    expect(startsOf(plan({ ...s, now: T0 + HOUR - 900 }, policy).actions)[0]).toBe(tenOClock);
  });

  test("a market opens only on a round of the feed's current stats epoch", async () => {
    const s = await snapshotOf(h);
    const tenOClock = BigInt(T0 + HOUR);
    const rs = roundSide(s);
    const feed = s.served[0]!.feed!;
    const oldEpoch = {
      ...s,
      rounds: {
        ...rs,
        rounds: rs.rounds.map((r) =>
          r.round.windowStart === tenOClock ? { ...r, round: { ...r.round, statsEpoch: feed.statsEpoch - 1 } } : r,
        ),
      },
    };
    // 10:00's round predates the epoch (the adapter refuses it): the period moves on to 10:10.
    expect(startsOf(plan(oldEpoch, policy).actions)[0]).toBe(tenOClock + 600n);
  });

  test("a feed whose rounds await a source sync gets them synced first, and no market that tick", async () => {
    const s = await snapshotOf(h);
    const rs = roundSide(s);
    const ahead = rs.rounds.filter((r) => r.round.windowStart > BigInt(s.now)).map((r) => r.round.windowStart);
    // One round ahead already settled (as a retired feed's are): the oracle syncs pending rounds only.
    const settledAhead = ahead.reduce((a, b) => (a > b ? a : b));
    const moved = withFeed(
      {
        ...s,
        rounds: {
          ...rs,
          rounds: rs.rounds.map((r) =>
            r.round.windowStart === settledAhead
              ? { ...r, round: { ...r.round, result: { ...r.round.result, tag: 2, reason: 5 } } }
              : r,
          ),
        },
      },
      { source: parseSource("youtube:3MUS7A8OTXo") },
    );
    const { actions } = plan(moved, policy);
    const syncs = actions.filter((a) => a.kind === "syncRoundSource");
    const pending = ahead.filter((w) => w !== settledAhead).sort((a, b) => Number(a - b));
    expect(syncs.flatMap((a) => a.windowStarts)).toEqual(pending);
    expect(actions.slice(0, syncs.length)).toEqual(syncs);
    expect(opensOf(actions)).toEqual([]);
    // In sync: no syncs, and the markets are planned.
    expect(plan(s, policy).actions.filter((a) => a.kind === "syncRoundSource")).toEqual([]);
  });

  test("source syncs keep the SOL reserve as late opens do: earliest first, the rest deferred and alerted", async () => {
    const moved = withFeed(await snapshotOf(h), { source: parseSource("youtube:3MUS7A8OTXo") });
    // A wide alone-margin: several sync transactions.
    const wide = { ...policy, config: { ...h.config, syncAloneMarginSecs: 1800 } };
    const all = plan(moved, wide).actions;
    const syncs = all.filter((a) => a.kind === "syncRoundSource");
    expect(syncs.length).toBeGreaterThan(1);
    // Everything else the tick sends comes first: rounds to open (rent and fee) and other actions (a fee each).
    const fee = 5_000n;
    const rent = BigInt(Math.max(...roundSide(moved).rounds.map((r) => r.lamports)));
    const opens = all.filter((a) => a.kind === "openRound").length;
    const before = BigInt(opens) * (rent + fee) + BigInt(all.length - opens - syncs.length) * fee;
    const funded = (lamports: bigint) => plan({ ...moved, wallet: { ...moved.wallet, lamports } }, wide);
    const exact = funded(h.config.reserveSol + before + BigInt(syncs.length) * fee);
    expect(exact.actions.filter((a) => a.kind === "syncRoundSource")).toEqual(syncs);
    expect(exact.alerts.map((a) => a.kind)).not.toContain("syncsDeferred");
    const short = funded(h.config.reserveSol + before + BigInt(syncs.length) * fee - 1n);
    expect(short.actions.filter((a) => a.kind === "syncRoundSource")).toEqual(syncs.slice(0, -1));
    expect(short.alerts.map((a) => a.kind)).toContain("syncsDeferred");
  });

  test("finalize waits until the snapshot shows every reveal", async () => {
    const [a, b] = [await env.addVerifier(), await env.addVerifier()];
    const w = T0 + 600;
    await verify(h, [a, b], w, [57n, 57n]);
    env.chain.setTime(Number((await round(h, w))!.revealEnd));
    const s = await snapshotOf(h);
    expect(plan(s, policy).actions.filter((x) => x.kind === "finalize").length).toBe(1);
    const key = oraclePda.round(h.feed, w).toBase58();
    const rs = roundSide(s);
    const lagging = { ...s, rounds: { ...rs, commits: new Map([[key, rs.commits.get(key)!.slice(1)]]) } };
    expect(plan(lagging, policy).actions.filter((x) => x.kind === "finalize")).toEqual([]);
  });
});

describe("a window a market follows", () => {
  test("a followed window without a round: opened if it operates, resolved once it started outside the hours", async () => {
    const h = await marketHarness();
    await h.keeper().tick();
    await h.keeper().tick(); // markets on 10:00 and 11:00
    const policy = policyOf(h);
    const s = await snapshotOf(h);
    expect(s.markets.ok && s.markets.unresolved.length).toBe(2);
    const wA = BigInt(T0 + HOUR);
    const rs = roundSide(s);
    const missing = { ...s, rounds: { ...rs, rounds: rs.rounds.filter((r) => r.round.windowStart !== wA) } };
    const offHours = withFeed(missing, { hours: ALL_HOURS & ~(1 << 10) });
    const onWA = (snap: Snapshot, now: bigint) =>
      plan({ ...snap, now: Number(now) }, policy).actions.flatMap((a) =>
        a.kind === "resolve" && a.market.market.windowStart === wA
          ? ["resolve"]
          : a.kind === "openRound" && a.windowStart === wA
            ? [a.why]
            : [],
      );
    // Operating: opened late (it fails at once, and the market rolls on).
    expect(onWA(missing, wA + 60n)).toEqual(["followed"]);
    // Outside the hours: no round, ever; once the window has started it is a failed window and the market rolls.
    expect(onWA(offHours, wA - 60n)).toEqual([]);
    expect(onWA(offHours, wA + 60n)).toEqual(["resolve"]);
  });
});

describe("the order of round opens", async () => {
  test("a window a market follows comes first, then upcoming windows earliest first, then late ones", async () => {
    const h = await marketHarness();
    const keeper = h.keeper();
    await keeper.tick();
    await keeper.tick(); // markets on 10:00 and 11:00
    const s = await snapshotOf(h);
    expect(s.markets.ok && s.markets.unresolved.length).toBe(2);
    // As if the 11:00 round, two upcoming ones and two started ones had never been opened (late opens allowed).
    h.config.lateOpensPerTick = 6;
    const drop = new Set([T0 + 2 * HOUR, T0 + 1200, T0 + 3000, T0, T0 - 600].map(String));
    h.env.chain.setTime(T0 + 300);
    const rs = roundSide(s);
    const now = {
      ...s,
      now: T0 + 300,
      rounds: { ...rs, rounds: rs.rounds.filter((r) => !drop.has(r.round.windowStart.toString())) },
    };
    const opens = plan(now, policyOf(h)).actions.flatMap((a) =>
      a.kind === "openRound"
        ? [[a.why, Number(a.windowStart) - T0, a.deadline === null ? null : Number(a.deadline) - T0]]
        : [],
    );
    // Every window still in the future, followed by a market or not, has its start as deadline; the late one none.
    expect(opens).toEqual([
      ["followed", 2 * HOUR, 2 * HOUR],
      ["cadence", 1200, 1200],
      ["cadence", 3000, 3000],
      ["late", 0, null],
    ]);
  });

  test("upcoming windows of several feeds interleave by window start", async () => {
    const h = await harness({ config: { roundLeadSecs: 1800 } });
    await h.env.registerFeed({ name: "second", specHash: new Uint8Array(32).fill(2), offsetSecs: 300 });
    h.config.feeds.push("second");
    const { actions, failed } = await h.keeper().tick();
    expect(failed).toBe(0);
    const cadence = actions.flatMap((a) =>
      a.kind === "openRound" && a.why === "cadence" ? [Number(a.windowStart) - T0] : [],
    );
    expect(cadence).toEqual([300, 600, 900, 1200, 1500, 1800]);
  });
});

describe("refused market opens", async () => {
  // The programs refuse every open in hour 10; hour 11's are accepted.
  const h = await marketHarness();
  h.config.markets.windowEverySecs = 2 * HOUR; // one period, 10:00 to 12:00
  const keeper = refusingOpens(h, (w) => w < T0 + 2 * HOUR);
  await keeper.tick();

  test("pass the period on to its next window, one refusal per tick", async () => {
    const first = await keeper.tick();
    expect(startsOf(first.actions)).toEqual([BigInt(T0 + HOUR)]);
    expect(first.failed).toBe(1);
    expect(h.logs.some((l) => l.startsWith("WARN open market") && l.includes("ineligibleHourHistory"))).toBe(true);
    const second = await keeper.tick();
    expect(startsOf(second.actions)).toEqual([BigInt(T0 + HOUR + 600)]);
  });

  test("are not retried while what eligibility depends on is unchanged, even as rounds open", async () => {
    // A window later a new round opens (rounds_opened changes); nothing eligibility reads does.
    const before = (await liveWindows(h)).length;
    h.env.chain.setTime(T0 + 600);
    const tried: bigint[] = [];
    for (let i = 0; i < 8; i++) tried.push(...startsOf((await keeper.tick()).actions));
    expect((await liveWindows(h)).length).toBeGreaterThan(before);
    // The rest of hour 10, each once, then 11:00, which is eligible; then nothing (the period has its market).
    expect(tried).toEqual([2, 3, 4, 5, 6].map((i) => BigInt(T0 + HOUR + i * 600)));
  });
});

describe("the refusal memo's key", () => {
  test("changes with the feed's stats epoch and operating hours, not with rounds opened", async () => {
    const h = await harness();
    const feed = (await snapshotOf(h)).served[0]!.feed!;
    const key = eligibilityState(feed);
    expect(eligibilityState({ ...feed, roundsOpened: feed.roundsOpened + 1n })).toBe(key);
    // A refusal under an earlier epoch or other hours says nothing about this one.
    expect(eligibilityState({ ...feed, statsEpoch: feed.statsEpoch + 1 })).not.toBe(key);
    expect(eligibilityState({ ...feed, hours: feed.hours & ~1 })).not.toBe(key);
  });
});

describe("a refused market open", () => {
  test("is retried once the feed's history changes", async () => {
    const h = await marketHarness();
    h.config.markets.windowEverySecs = 2 * HOUR;
    // Refused until the feed's history changes (as when the snapshot showed a state the programs no longer hold).
    let changed = false;
    const k = refusingOpens(h, () => !changed);
    await k.tick();
    const refused = await k.tick();
    expect([startsOf(refused.actions), refused.failed]).toEqual([[BigInt(T0 + HOUR)], 1]);
    // A failed action is in the recent transactions, never in the counters.
    const status = JSON.parse(readFileSync(h.config.statusPath, "utf8")) as Status;
    expect(status.counts.markets).toBeUndefined();
    expect(status.recent[0]).toMatchObject({ action: "openMarket", error: expect.stringContaining("ineligible") });
    await h.env.recordHistory(h.feed, HISTORY);
    changed = true;
    const again = await k.tick();
    expect([startsOf(again.actions), again.failed]).toEqual([[BigInt(T0 + HOUR)], 0]);
  });
});

describe("the pause list", async () => {
  test("unreadable: every feed is paused and alerted on, where markets would otherwise open", async () => {
    const h = await marketHarness();
    await h.keeper().tick();
    const broken = new (await import("../src/keeper")).Keeper({
      chain: h.env.chain,
      payer: h.payer,
      config: h.config,
      paused: () => readPauseList(join(mkdtempSync(join(tmpdir(), "keeper-")), "missing.json")),
      status: new StatusBook(h.config.statusPath, h.payer.publicKey),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    });
    const { actions, alerts } = await broken.tick();
    expect(opensOf(actions)).toEqual([]);
    expect(alerts.map((a) => a.kind)).toContain("pauseList");
    // The control: the same chain with a readable, empty pause list opens them.
    expect(startsOf((await h.keeper().tick()).actions).length).toBe(2);
  });

  test("names that match no served feed are alerted on", async () => {
    const h = await harness();
    h.paused.add("tokyo-yasukun");
    const { alerts } = await h.keeper().tick();
    expect(alerts.filter((a) => a.kind === "pauseList").map((a) => a.message)).toEqual([
      "pause list names feeds this keeper does not serve: tokyo-yasukun",
    ]);
  });

  test("is read from its file, relative to the configuration", () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-config-"));
    writeFileSync(
      join(dir, "keeper.json"),
      JSON.stringify({ feeds: [FEED], statusPath: "s.json", pauseListPath: "p.json" }),
    );
    const config = loadConfig(join(dir, "keeper.json"));
    expect([config.statusPath, config.pauseListPath]).toEqual([join(dir, "s.json"), join(dir, "p.json")]);
    expect(() => readPauseList(config.pauseListPath)).toThrow(/ENOENT/);
    writeFileSync(config.pauseListPath, JSON.stringify({ paused: [FEED] }));
    expect(readPauseList(config.pauseListPath)).toEqual(new Set([FEED]));
    writeFileSync(config.pauseListPath, JSON.stringify({ paused: FEED }));
    expect(() => readPauseList(config.pauseListPath)).toThrow();
  });
});

describe("the status file", () => {
  test("an unreadable one is moved aside and alerted on, and the keeper runs", async () => {
    const h = await harness();
    writeFileSync(h.config.statusPath, "{ not json");
    const { alerts, failed } = await h.keeper().tick();
    expect(failed).toBe(0);
    expect(alerts.map((a) => a.kind)).toContain("statusFile");
    const dir = join(h.config.statusPath, "..");
    expect(readdirSync(dir).filter((f) => f.startsWith("status.json.unreadable-")).length).toBe(1);
    // The next process finds a good file and raises nothing.
    expect((await h.keeper().tick()).alerts).toEqual([]);
  });
});
