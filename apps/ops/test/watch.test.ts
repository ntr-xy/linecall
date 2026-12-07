// The watchdog's decisions: each check raises its condition, a condition is told once, reminded, and resolved, events
// are told once, and the heartbeat goes out on its period.

import { expect, test } from "bun:test";
import { decide, DEFAULT_LIMITS, EMPTY_STATE, findings as findingsOf, type Observations } from "../src/watch";

const NOW = 1_796_700_000;
const healthy = (over: Partial<Observations> = {}): Observations => ({
  now: NOW,
  keeper: { ok: true, updatedAt: NOW - 20, alerts: [], wallet: { sol: "2.0000", usdc: "1300.00" } },
  api: { ok: true },
  drip: {
    ok: true,
    enabled: true,
    pool: "Pool111",
    wallet: "Drip111",
    balances: { at: NOW - 20, dripsLeft: { sol: 41, pool: 300 } },
  },
  feeds: [
    {
      name: "tokyo",
      ok: true,
      rounds: [
        { windowStart: NOW - 900, outcome: { kind: "pending" } },
        { windowStart: NOW - 1800, outcome: { kind: "final", value: "41" } },
        { windowStart: NOW - 2700, outcome: { kind: "failed", reason: "noQuorum" } },
      ],
    },
  ],
  programs: {
    ok: true,
    readAt: NOW - 100,
    readOk: true,
    readError: null,
    deployed: [
      {
        name: "oracle",
        loader: "upgradeable",
        upgradeAuthority: "Upgrader1",
        idl: { status: "matches", metadataAddress: "OracleIdl1", reason: null },
      },
      {
        name: "pmamm",
        loader: "upgradeable",
        upgradeAuthority: "Upgrader1",
        idl: { status: "matches", metadataAddress: "PmammIdl1", reason: null },
      },
    ],
  },
  services: [{ name: "keeper", loaded: true, running: true, runs: 1 }],
  diskFreeBytes: 50 * 2 ** 30,
  ...over,
});
/** The watch's configuration: both programs upgradeable by one key. */
const EXPECTED = { upgradeAuthorities: { oracle: "Upgrader1", pmamm: "Upgrader1" } };
const findings = (o: Observations, limits: typeof DEFAULT_LIMITS, runs: Record<string, number>) =>
  findingsOf(o, limits, runs, EXPECTED);
/** The same observations `secs` later, the keeper having kept its status fresh and the API its drip's balances and its
 * programs read. */
const after = (o: Observations, secs: number): Observations => ({
  ...o,
  now: o.now + secs,
  keeper: o.keeper.ok ? { ...o.keeper, updatedAt: o.keeper.updatedAt + secs } : o.keeper,
  drip:
    o.drip.ok && o.drip.enabled && o.drip.balances
      ? { ...o.drip, balances: { ...o.drip.balances, at: o.drip.balances.at + secs } }
      : o.drip,
  programs:
    o.programs.ok && o.programs.readAt !== null ? { ...o.programs, readAt: o.programs.readAt + secs } : o.programs,
});
const ids = (o: Observations, runs: Record<string, number> = { keeper: 1 }) =>
  findings(o, DEFAULT_LIMITS, runs).map((f) => f.id);
const TIMING = { confirmSecs: 120, repeatSecs: 6 * 3600, heartbeatSecs: 24 * 3600 };

test("a healthy system has no findings", () => {
  expect(ids(healthy())).toEqual([]);
});

test("each check raises its condition", () => {
  expect(
    ids(healthy({ keeper: { ok: true, updatedAt: NOW - 301, alerts: [], wallet: { sol: "1", usdc: "1" } } })),
  ).toEqual(["keeper.stale"]);
  expect(
    ids(
      healthy({
        keeper: {
          ok: true,
          updatedAt: NOW,
          alerts: [
            { kind: "lowSol", message: "0.2 SOL" },
            { kind: "stuckRound", message: "a" },
            { kind: "stuckRound", message: "b" },
          ],
          wallet: { sol: "0.2", usdc: "1" },
        },
      }),
    ),
  ).toEqual(["keeper.alert.lowSol", "keeper.alert.stuckRound"]);
  expect(ids(healthy({ keeper: { ok: false, error: "ENOENT" } }))).toEqual(["keeper.status"]);
  expect(ids(healthy({ api: { ok: false, error: "503" } }))).toEqual(["api.health"]);
  expect(ids(healthy({ diskFreeBytes: 2 ** 30 }))).toEqual(["disk.low"]);
  const drip = (balances: { at: number; dripsLeft: { sol: number; pool: number } } | null) =>
    healthy({ drip: { ok: true, enabled: true, pool: "Pool111", wallet: "Drip111", balances } });
  expect(ids(drip({ at: NOW, dripsLeft: { sol: 41, pool: 19 } }))).toEqual(["drip.poolLow"]);
  expect(findings(drip({ at: NOW, dripsLeft: { sol: 41, pool: 19 } }), DEFAULT_LIMITS, {})[0]!.message).toContain(
    "Pool111",
  );
  expect(ids(drip({ at: NOW, dripsLeft: { sol: 19, pool: 0 } }))).toEqual(["drip.poolLow", "drip.solLow"]);
  expect(ids(drip({ at: NOW, dripsLeft: { sol: 20, pool: 20 } }))).toEqual([]);
  expect(ids(drip({ at: NOW - 301, dripsLeft: { sol: 0, pool: 0 } }))).toEqual(["drip.unread"]);
  expect(ids(drip(null))).toEqual(["drip.unread"]);
  expect(ids(healthy({ drip: { ok: false, error: "ECONNREFUSED" } }))).toEqual(["drip.unreadable"]);
  expect(ids(healthy({ drip: { ok: true, enabled: false } }))).toEqual([]);
  expect(ids(healthy({ services: [{ name: "keeper", loaded: false, running: false, runs: null }] }))).toEqual([
    "service.keeper.unloaded",
  ]);
  expect(ids(healthy({ services: [{ name: "keeper", loaded: true, running: false, runs: 3 }] }))).toEqual([
    "service.keeper.down",
    "service.keeper.restarted",
  ]);
});

test("a program whose upgrade authority is not the expected one, or whose IDL is not the build's, is a condition", () => {
  type Deployed = Extract<Observations["programs"], { ok: true }>["deployed"][number];
  const served = { ok: true, readAt: NOW - 100, readOk: true, readError: null } as const;
  const programs = (...deployed: Deployed[]) => healthy({ programs: { ...served, deployed } });
  const oracle = (over: Partial<Deployed> = {}): Deployed => ({
    name: "oracle",
    loader: "upgradeable",
    upgradeAuthority: "Upgrader1",
    idl: { status: "matches", metadataAddress: "OracleIdl1", reason: null },
    ...over,
  });
  const pmamm: Deployed = {
    ...oracle(),
    name: "pmamm",
    idl: { status: "matches", metadataAddress: "PmammIdl1", reason: null },
  };
  expect(ids(programs(oracle({ upgradeAuthority: "Stranger1" }), pmamm))).toEqual(["program.oracle.authority"]);
  const changed = findings(programs(oracle({ upgradeAuthority: null }), pmamm), DEFAULT_LIMITS, {})[0]!;
  expect(changed).toMatchObject({ severity: "urgent", title: "Program oracle: upgrade authority changed" });
  expect(changed.message).toStartWith("it is nobody (immutable), the watch expects Upgrader1.");
  for (const status of ["differs", "missing", "unreadable"] as const)
    expect(ids(programs(oracle({ idl: { status, metadataAddress: "OracleIdl1", reason: null } }), pmamm))).toEqual([
      "program.oracle.idl",
    ]);
  // Every program is accounted for both ways: one the API does not serve, one the watch does not expect.
  expect(ids(programs(oracle()))).toEqual(["program.pmamm.unread"]);
  expect(ids(programs(oracle(), pmamm, { ...pmamm, name: "other" }))).toEqual(["program.other.unexpected"]);
  // An immutable program is expected as such.
  expect(
    findingsOf(
      programs(oracle({ upgradeAuthority: null }), pmamm),
      DEFAULT_LIMITS,
      { keeper: 1 },
      {
        upgradeAuthorities: { oracle: null, pmamm: "Upgrader1" },
      },
    ),
  ).toEqual([]);
  expect(ids(healthy({ programs: { ok: false, error: "ECONNREFUSED" } }))).toEqual(["programs.unreadable"]);
  // A program no longer deployed by the upgradeable loader is told as such, not as a changed authority.
  expect(ids(programs(oracle({ loader: "closed", upgradeAuthority: null }), pmamm))).toEqual(["program.oracle.loader"]);
  // What is served is the last good read: a failing or old read is a condition of its own, never a silent green.
  const read = (readAt: number | null, readOk: boolean, readError: string | null) =>
    healthy({ programs: { ok: true, readAt, readOk, readError, deployed: [oracle(), pmamm] } });
  expect(ids(read(NOW - 100, false, "dataSlice refused"))).toEqual(["programs.unread"]);
  expect(findings(read(NOW - 600, false, "dataSlice refused"), DEFAULT_LIMITS, {})[0]!.message).toBe(
    "the API's last read failed: dataSlice refused; what it serves was read 10 min ago",
  );
  expect(ids(read(NOW - 1201, true, null))).toEqual(["programs.unread"]);
  expect(ids(read(null, false, null))).toEqual(["programs.unread"]);
  expect(ids(read(NOW - 1200, true, null))).toEqual([]);
});

test("a feed is failing only when its latest settled rounds all failed, pending ones aside", () => {
  const rounds = (kinds: ("pending" | "final" | "failed")[]) =>
    kinds.map((kind, i) => ({
      windowStart: NOW - 900 * (i + 1),
      outcome:
        kind === "pending"
          ? ({ kind } as const)
          : kind === "final"
            ? ({ kind, value: "40" } as const)
            : ({ kind, reason: "noQuorum" } as const),
    }));
  const feed = (kinds: ("pending" | "final" | "failed")[]) =>
    healthy({ feeds: [{ name: "tokyo", ok: true, rounds: rounds(kinds) }] });
  expect(ids(feed(["pending", "failed", "failed", "failed", "final"]))).toEqual(["feed.tokyo.failing"]);
  expect(ids(feed(["failed", "failed", "final", "failed"]))).toEqual([]);
  expect(ids(feed(["failed", "failed"]))).toEqual([]);
});

test("a condition is told once it has lasted, reminded after the repeat period, and told when it clears", () => {
  const sick = healthy({ api: { ok: false, error: "503" } });
  const seen = decide({ ...EMPTY_STATE, heartbeatAt: NOW }, findings(sick, DEFAULT_LIMITS, {}), sick, TIMING);
  expect(seen.send).toEqual([]);

  const confirmed = after(sick, 120);
  const first = decide(seen.next, findings(confirmed, DEFAULT_LIMITS, {}), confirmed, TIMING);
  expect(first.send.map((n) => n.title)).toEqual(["API unhealthy"]);

  const later = after(confirmed, 600);
  expect(decide(first.next, findings(later, DEFAULT_LIMITS, {}), later, TIMING).send).toEqual([]);

  const muchLater = after(confirmed, 6 * 3600);
  const reminded = decide(first.next, findings(muchLater, DEFAULT_LIMITS, {}), muchLater, TIMING);
  expect(reminded.send.map((n) => n.title)).toEqual(["Still: API unhealthy"]);

  const well = after(healthy(), 7 * 3600);
  const cleared = decide(reminded.next, findings(well, DEFAULT_LIMITS, {}), well, TIMING);
  expect(cleared.send.map((n) => n.title)).toEqual(["Resolved: api.health"]);
  expect(cleared.next.active).toEqual({});
});

test("a blip that clears before it is confirmed is never told, nor its clearing", () => {
  const sick = healthy({ api: { ok: false, error: "ECONNREFUSED" } });
  const seen = decide({ ...EMPTY_STATE, heartbeatAt: NOW }, findings(sick, DEFAULT_LIMITS, {}), sick, TIMING);
  const well = after(healthy(), 60);
  const cleared = decide(seen.next, findings(well, DEFAULT_LIMITS, {}), well, TIMING);
  expect([...seen.send, ...cleared.send]).toEqual([]);
  expect(cleared.next.active).toEqual({});
});

test("a restart is an event: told once, then the new run count is the baseline", () => {
  const o = healthy({ services: [{ name: "keeper", loaded: true, running: true, runs: 2 }] });
  const state = { ...EMPTY_STATE, runs: { keeper: 1 }, heartbeatAt: NOW };
  const once = decide(state, findings(o, DEFAULT_LIMITS, state.runs), o, TIMING);
  expect(once.send.map((n) => n.title)).toEqual(["keeper restarted"]);
  expect(decide(once.next, findings(o, DEFAULT_LIMITS, once.next.runs), o, TIMING).send).toEqual([]);
});

test("the heartbeat goes out on its period with the wallet and the rounds", () => {
  const o = healthy();
  const beat = decide(EMPTY_STATE, [], o, TIMING);
  expect(beat.send).toHaveLength(1);
  expect(beat.send[0]!.title).toBe("Parallax OK");
  expect(beat.send[0]!.message).toContain("keeper 2.0000 SOL, 1300.00 mUSDC");
  expect(beat.send[0]!.message).toContain("drip: 300 drips of mUSDC, 41 of SOL");
  expect(beat.send[0]!.message).toContain("tokyo: 1/2 recent rounds final");
  expect(decide(beat.next, [], after(o, 3600), TIMING).send).toEqual([]);
});
