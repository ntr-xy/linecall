// The watchdog's decisions, pure: what is wrong given one round of observations (`findings`), and what to tell the
// operator given what was already told (`decide`). watch-main.ts gathers the observations and sends the messages.
//
// A finding is either a condition (present until it clears: told once it has lasted `confirmSecs`, so a blip such as a
// service still starting is never told; reminded every `repeatSecs` while it lasts; told again when it clears, if it
// was told) or an event (told at once: a service restarted).

export type Severity = "urgent" | "high" | "default";

export type Finding = { id: string; severity: Severity; title: string; message: string; event: boolean };

export type RoundOutcome = { kind: "pending" } | { kind: "final"; value: string } | { kind: "failed"; reason: string };

export type Observations = {
  /** Unix seconds. */
  now: number;
  keeper:
    | {
        ok: true;
        /** Unix seconds of the status file's last write. */
        updatedAt: number;
        alerts: readonly { kind: string; message: string }[];
        wallet: { sol: string; usdc: string | null };
      }
    | { ok: false; error: string };
  api: { ok: true } | { ok: false; error: string };
  /** The API's drip (GET /v1/drip): its pool and SOL as it last read them, in drips they still cover. */
  drip:
    | { ok: true; enabled: false }
    | {
        ok: true;
        enabled: true;
        /** The drip wallet's collateral account, which ops refills. */
        pool: string;
        wallet: string;
        balances: { at: number; dripsLeft: { sol: number; pool: number } } | null;
      }
    | { ok: false; error: string };
  feeds: readonly (
    | { name: string; ok: true; rounds: readonly { windowStart: number; outcome: RoundOutcome }[] }
    | { name: string; ok: false; error: string }
  )[];
  /**
   * Our programs' deployments as the API serves them (GET /v1/stats `programs`): its last successful read (`readAt`,
   * API local time; null: none yet) and how its last read went (`readOk`, `readError`).
   */
  programs:
    | {
        ok: true;
        readAt: number | null;
        readOk: boolean;
        readError: string | null;
        deployed: readonly {
          name: string;
          loader: string;
          upgradeAuthority: string | null;
          idl: {
            status: "matches" | "differs" | "missing" | "unreadable";
            metadataAddress: string;
            reason: string | null;
          };
        }[];
      }
    | { ok: false; error: string };
  services: readonly { name: string; loaded: boolean; running: boolean; runs: number | null }[];
  diskFreeBytes: number;
};

/** What the deployment must be, from the watch's configuration. */
export type Expected = {
  /** Each program's upgrade authority, by name (null: immutable); a program the API serves must be listed. */
  upgradeAuthorities: Readonly<Record<string, string | null>>;
};

export type Limits = {
  /** The keeper's status file older than this: the keeper is stuck or gone. */
  keeperStaleSecs: number;
  /** This many settled rounds in a row failed: the feed is failing (its stream ended or moved, the camera changed). */
  failedRoundsInARow: number;
  diskFreeMinBytes: number;
  /** The drip's pool or SOL covers fewer drips than this: refill it before players are turned away. */
  dripMinDrips: number;
  /** The drip's balances last read longer ago than this: the API cannot read them (it reads them every 30 s). */
  dripStaleSecs: number;
  /** The programs last read longer ago than this: the API cannot read them (it reads them every 300 s). */
  programsStaleSecs: number;
};

export const DEFAULT_LIMITS: Limits = {
  keeperStaleSecs: 300,
  failedRoundsInARow: 3,
  diskFreeMinBytes: 5 * 2 ** 30,
  dripMinDrips: 20,
  dripStaleSecs: 300,
  programsStaleSecs: 1200,
};

/** What is wrong now. `previousRuns`: each service's launchd run count when last observed (restarts since). */
export function findings(
  o: Observations,
  limits: Limits,
  previousRuns: Readonly<Record<string, number>>,
  expected: Expected,
): Finding[] {
  const out: Finding[] = [];
  const condition = (id: string, severity: Severity, title: string, message: string) =>
    out.push({ id, severity, title, message, event: false });

  if (!o.keeper.ok) condition("keeper.status", "urgent", "Keeper status unreadable", o.keeper.error);
  else {
    const age = o.now - o.keeper.updatedAt;
    if (age > limits.keeperStaleSecs)
      condition(
        "keeper.stale",
        "urgent",
        "Keeper stalled",
        `its status was last written ${Math.round(age / 60)} min ago`,
      );
    // The keeper's own alerts (low SOL or mUSDC, unresolved markets, stuck rounds, …), one condition per kind.
    const byKind = new Map<string, string[]>();
    for (const a of o.keeper.alerts) byKind.set(a.kind, [...(byKind.get(a.kind) ?? []), a.message]);
    for (const [kind, messages] of byKind)
      condition(`keeper.alert.${kind}`, "high", `Keeper: ${kind}`, messages.join("\n"));
  }

  if (!o.api.ok) condition("api.health", "high", "API unhealthy", o.api.error);

  if (!o.drip.ok) condition("drip.unreadable", "high", "Drip status unreadable", o.drip.error);
  else if (o.drip.enabled) {
    const b = o.drip.balances;
    if (b === null || o.now - b.at > limits.dripStaleSecs)
      condition(
        "drip.unread",
        "high",
        "Drip balances unread",
        b === null
          ? "the API has not read them since it started"
          : `last read ${Math.round((o.now - b.at) / 60)} min ago`,
      );
    else {
      if (b.dripsLeft.pool < limits.dripMinDrips)
        condition(
          "drip.poolLow",
          "high",
          "Drip pool low",
          `its mUSDC covers ${b.dripsLeft.pool} more drip(s): refill the pool ${o.drip.pool} from the faucet`,
        );
      if (b.dripsLeft.sol < limits.dripMinDrips)
        condition(
          "drip.solLow",
          "high",
          "Drip SOL low",
          `its SOL above the reserve covers ${b.dripsLeft.sol} more drip(s): fund the drip wallet ${o.drip.wallet}`,
        );
    }
  }

  for (const f of o.feeds) {
    if (!f.ok) {
      condition(`feed.${f.name}.unreadable`, "high", `Feed ${f.name}: rounds unreadable`, f.error);
      continue;
    }
    const settled = f.rounds
      .filter((r) => r.outcome.kind !== "pending")
      .toSorted((a, b) => b.windowStart - a.windowStart)
      .slice(0, limits.failedRoundsInARow);
    if (settled.length === limits.failedRoundsInARow && settled.every((r) => r.outcome.kind === "failed"))
      condition(
        `feed.${f.name}.failing`,
        "urgent",
        `Feed ${f.name}: rounds failing`,
        `the last ${settled.length} settled rounds failed (` +
          settled.map((r) => (r.outcome.kind === "failed" ? r.outcome.reason : "")).join(", ") +
          `). If the stream ended or moved, set the feed's new source (parallax-admin set-source).`,
      );
  }

  if (!o.programs.ok) condition("programs.unreadable", "high", "Programs unreadable", o.programs.error);
  else {
    // What is served is the last successful read: say when it is not fresh, then judge it as it stands.
    const { readAt, readOk, readError } = o.programs;
    if (!readOk || readAt === null || o.now - readAt > limits.programsStaleSecs)
      condition(
        "programs.unread",
        "high",
        "Programs read failing",
        [
          readError === null ? null : `the API's last read failed: ${readError}`,
          readAt === null
            ? "the API has no read of them"
            : `what it serves was read ${Math.round((o.now - readAt) / 60)} min ago`,
        ]
          .filter((l) => l !== null)
          .join("; "),
      );
    const deployed = new Map(o.programs.deployed.map((p) => [p.name, p]));
    const names = [...new Set([...Object.keys(expected.upgradeAuthorities), ...deployed.keys()])];
    for (const name of names) {
      const p = deployed.get(name);
      const want = expected.upgradeAuthorities[name];
      if (!p) {
        condition(
          `program.${name}.unread`,
          "high",
          `Program ${name}: deployment unread`,
          "the API serves no deployment for it (it reads them at every reconcile)",
        );
        continue;
      }
      if (p.loader !== "upgradeable")
        condition(
          `program.${name}.loader`,
          "urgent",
          `Program ${name}: ${p.loader}`,
          `it is no longer an upgradeable-loader program (${p.loader}): it is not the deployment the watch knows.`,
        );
      else if (want === undefined)
        condition(
          `program.${name}.unexpected`,
          "high",
          `Program ${name}: not watched`,
          `the API serves it, upgradeable by ${p.upgradeAuthority ?? "nobody"}; add its upgrade authority to the ` +
            `watch's programs`,
        );
      else if (p.upgradeAuthority !== want)
        condition(
          `program.${name}.authority`,
          "urgent",
          `Program ${name}: upgrade authority changed`,
          `it is ${p.upgradeAuthority ?? "nobody (immutable)"}, the watch expects ${want ?? "nobody (immutable)"}. ` +
            `If this was not planned, the key that can replace the program's code is not ours.`,
        );
      if (p.idl.status !== "matches")
        condition(
          `program.${name}.idl`,
          "high",
          `Program ${name}: IDL ${p.idl.status}`,
          `the IDL published at ${p.idl.metadataAddress} ` +
            (p.idl.status === "differs"
              ? "is not the one this build has"
              : p.idl.status === "missing"
                ? "does not exist"
                : `cannot be read as JSON (${p.idl.reason ?? "no reason given"})`) +
            `: explorers decode its transactions with it. Publish it (operators/admin/RUNBOOK.md, anchor idl upgrade).`,
        );
    }
  }

  for (const s of o.services) {
    if (!s.loaded) condition(`service.${s.name}.unloaded`, "urgent", `${s.name} not loaded`, "launchd does not run it");
    else if (!s.running)
      condition(`service.${s.name}.down`, "urgent", `${s.name} down`, "loaded but not running (crash loop?)");
    const before = previousRuns[s.name];
    if (s.runs !== null && before !== undefined && s.runs > before)
      out.push({
        id: `service.${s.name}.restarted`,
        severity: "default",
        title: `${s.name} restarted`,
        message: `launchd started it ${s.runs - before} more time(s) (it exited; see its log)`,
        event: true,
      });
  }

  if (o.diskFreeBytes < limits.diskFreeMinBytes)
    condition("disk.low", "high", "Disk nearly full", `${(o.diskFreeBytes / 2 ** 30).toFixed(1)} GiB free`);

  return out;
}

/** A condition seen and not yet cleared: since when, and when it was last told (null: not yet, still confirming). */
export type Told = { since: number; lastSent: number | null; message: string };
export type WatchState = {
  /** Conditions seen and not yet cleared, by id (told or still confirming). */
  active: Record<string, Told>;
  /** Each service's launchd run count when last observed. */
  runs: Record<string, number>;
  /** When the last heartbeat went out (unix s). */
  heartbeatAt: number;
};

export const EMPTY_STATE: WatchState = { active: {}, runs: {}, heartbeatAt: 0 };

export type Notification = { title: string; message: string; severity: Severity; tags: string[] };

/**
 * What to send now, and the state once it is sent: conditions that have lasted `confirmSecs`, reminders of lasting
 * ones every `repeatSecs`, cleared ones that were told, events, and a heartbeat every `heartbeatSecs` (so a dead
 * watchdog is noticed: the heartbeat stops).
 */
export function decide(
  state: WatchState,
  found: readonly Finding[],
  o: Observations,
  timing: { confirmSecs: number; repeatSecs: number; heartbeatSecs: number },
): { send: Notification[]; next: WatchState } {
  const send: Notification[] = [];
  const active: Record<string, Told> = {};
  for (const f of found) {
    if (f.event) {
      send.push({ title: f.title, message: f.message, severity: f.severity, tags: ["arrows_counterclockwise"] });
      continue;
    }
    const told = state.active[f.id] ?? { since: o.now, lastSent: null, message: f.message };
    if (told.lastSent === null) {
      if (o.now - told.since >= timing.confirmSecs) {
        send.push({ title: f.title, message: f.message, severity: f.severity, tags: ["rotating_light"] });
        active[f.id] = { ...told, lastSent: o.now, message: f.message };
      } else active[f.id] = { ...told, message: f.message };
    } else if (o.now - told.lastSent >= timing.repeatSecs) {
      const mins = Math.round((o.now - told.since) / 60);
      send.push({
        title: `Still: ${f.title}`,
        message: `${f.message}\n(for ${mins} min)`,
        severity: f.severity,
        tags: ["warning"],
      });
      active[f.id] = { ...told, lastSent: o.now, message: f.message };
    } else active[f.id] = { ...told, message: f.message };
  }
  for (const [id, told] of Object.entries(state.active))
    if (!(id in active) && told.lastSent !== null)
      send.push({
        title: `Resolved: ${id}`,
        message: `cleared after ${Math.round((o.now - told.since) / 60)} min (was: ${told.message})`,
        severity: "default",
        tags: ["white_check_mark"],
      });

  const open = Object.values(active).filter((t) => t.lastSent !== null).length;
  let heartbeatAt = state.heartbeatAt;
  if (o.now - state.heartbeatAt >= timing.heartbeatSecs) {
    const wallet = o.keeper.ok ? `keeper ${o.keeper.wallet.sol} SOL, ${o.keeper.wallet.usdc ?? "?"} mUSDC` : "keeper ?";
    const drip = !o.drip.ok
      ? ["drip ?"]
      : !o.drip.enabled
        ? []
        : [
            o.drip.balances === null
              ? "drip ?"
              : `drip: ${o.drip.balances.dripsLeft.pool} drips of mUSDC, ${o.drip.balances.dripsLeft.sol} of SOL`,
          ];
    const failed = o.feeds
      .filter((f) => f.ok)
      .map((f) => {
        const settled = f.ok ? f.rounds.filter((r) => r.outcome.kind !== "pending") : [];
        return `${f.name}: ${settled.filter((r) => r.outcome.kind === "final").length}/${settled.length} recent rounds final`;
      });
    send.push({
      title: open === 0 ? "Parallax OK" : `Parallax: ${open} open issue(s)`,
      message: [wallet, ...drip, ...failed, `${(o.diskFreeBytes / 2 ** 30).toFixed(0)} GiB free`].join("\n"),
      severity: "default",
      tags: ["heartbeat"],
    });
    heartbeatAt = o.now;
  }

  const runs: Record<string, number> = { ...state.runs };
  for (const s of o.services) if (s.runs !== null) runs[s.name] = s.runs;
  return { send, next: { active, runs, heartbeatAt } };
}
