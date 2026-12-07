#!/usr/bin/env bun
// parallax-watch: the watchdog service. Every interval it observes the live system (the keeper's status file, the
// API's health and its drip, each feed's recent rounds and our programs' deployments through the API, launchd's
// view of every service, free disk), decides what to tell (watch.ts) and pushes it to ntfy (https://ntfy.sh/<topic>, read on a phone with the ntfy app). What it has
// told is kept in a state file, so a restart neither repeats nor forgets an open issue.
//
//   bun product/ops/src/watch-main.ts [--config ~/.parallax/v3/watch.json]
//
// The configuration is machine-local (the topic is the only secret: whoever knows it reads the alerts). Format (also
// product/ops/watch.example.json):
//   { "ntfy": "https://ntfy.sh/<topic>", "api": "http://localhost:8787", "keeperStatus": "<status.json>",
//     "feeds": ["tokyo-yasukuni"], "programs": { "oracle": "<upgrade authority>", "pmamm": "<upgrade authority>" },
//     "services": "<services.json>", "state": "<watch-state.json>", "intervalSecs": 60 }
// `programs`: each program's expected upgrade authority (null: immutable), by the name GET /v1/stats gives it. It is
// required: add it to the machine's watch.json before deploying a watch that reads it (operators/admin/RUNBOOK.md §1).
// Paths may use ${HOME}.

import { existsSync, readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { agentState, run } from "./launchd";
import { loadServices } from "./services";
import {
  decide,
  DEFAULT_LIMITS,
  EMPTY_STATE,
  findings,
  type Notification,
  type Observations,
  type RoundOutcome,
  type WatchState,
} from "./watch";

const HOME = homedir();
const REPO = resolve(import.meta.dir, "../../..");
const expand = (s: string) => s.replaceAll("${HOME}", HOME);

const Config = z.strictObject({
  ntfy: z.url(),
  api: z.url(),
  keeperStatus: z.string().min(1).transform(expand),
  feeds: z.array(z.string().min(1)),
  /** Each program's expected upgrade authority (null: immutable), by name. */
  programs: z.record(z.string().min(1), z.string().min(1).nullable()),
  services: z.string().min(1).transform(expand),
  state: z.string().min(1).transform(expand),
  intervalSecs: z.int().positive().default(60),
  /** A condition is told once it has lasted this long (a blip, such as a service still starting, is not). */
  confirmSecs: z.int().nonnegative().default(120),
  repeatHours: z.number().positive().default(6),
  heartbeatHours: z.number().positive().default(24),
});
type Config = z.infer<typeof Config>;

const KeeperStatus = z.object({
  updatedAt: z.string(),
  wallet: z.object({ sol: z.string(), usdc: z.string().nullable() }),
  alerts: z.array(z.object({ kind: z.string(), message: z.string() })),
});
const Drip = z.union([
  z.object({
    enabled: z.literal(true),
    wallet: z.string(),
    pool: z.string(),
    balances: z.object({ at: z.int(), dripsLeft: z.object({ sol: z.int(), pool: z.int() }) }).nullable(),
  }),
  z.object({ enabled: z.literal(false) }),
]);
const Rounds = z.object({
  rounds: z.array(z.object({ windowStart: z.int(), outcome: z.custom<RoundOutcome>((v) => typeof v === "object") })),
});
const Programs = z.object({
  programs: z.object({
    readAt: z.int().nullable(),
    ok: z.boolean(),
    error: z.string().nullable(),
    programs: z.array(
      z.object({
        name: z.string(),
        loader: z.string(),
        upgradeAuthority: z.string().nullable(),
        idl: z.object({
          status: z.enum(["matches", "differs", "missing", "unreadable"]),
          metadataAddress: z.string(),
          reason: z.string().nullable(),
        }),
      }),
    ),
  }),
});
const State = z.object({
  active: z.record(z.string(), z.object({ since: z.number(), lastSent: z.number().nullable(), message: z.string() })),
  runs: z.record(z.string(), z.number()),
  heartbeatAt: z.number(),
});

const log = (msg: string) => console.log(`${new Date().toISOString()} [watch] ${msg}`);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  return { status: res.status, body: await res.json() };
}

async function observe(cfg: Config): Promise<Observations> {
  const now = Math.floor(Date.now() / 1000);
  let keeper: Observations["keeper"];
  try {
    const s = KeeperStatus.parse(JSON.parse(readFileSync(cfg.keeperStatus, "utf8")));
    keeper = { ok: true, updatedAt: Math.floor(Date.parse(s.updatedAt) / 1000), alerts: s.alerts, wallet: s.wallet };
  } catch (e) {
    keeper = { ok: false, error: errorText(e) };
  }
  let api: Observations["api"];
  try {
    const { status, body } = await getJson(`${cfg.api}/v1/health`);
    api = status === 200 ? { ok: true } : { ok: false, error: `${status}: ${JSON.stringify(body).slice(0, 300)}` };
  } catch (e) {
    api = { ok: false, error: errorText(e) };
  }
  let drip: Observations["drip"];
  try {
    const { status, body } = await getJson(`${cfg.api}/v1/drip`);
    if (status !== 200) drip = { ok: false, error: `${status}: ${JSON.stringify(body).slice(0, 300)}` };
    else {
      const d = Drip.parse(body);
      drip = d.enabled
        ? { ok: true, enabled: true, pool: d.pool, wallet: d.wallet, balances: d.balances }
        : { ok: true, enabled: false };
    }
  } catch (e) {
    drip = { ok: false, error: errorText(e) };
  }
  const feeds = await Promise.all(
    cfg.feeds.map(async (name): Promise<Observations["feeds"][number]> => {
      try {
        const { status, body } = await getJson(`${cfg.api}/v1/feeds/${encodeURIComponent(name)}/rounds?limit=12`);
        if (status !== 200) return { name, ok: false, error: `${status}: ${JSON.stringify(body).slice(0, 300)}` };
        return { name, ok: true, rounds: Rounds.parse(body).rounds };
      } catch (e) {
        return { name, ok: false, error: errorText(e) };
      }
    }),
  );
  let programs: Observations["programs"];
  try {
    const { status, body } = await getJson(`${cfg.api}/v1/stats`);
    if (status !== 200) programs = { ok: false, error: `${status}: ${JSON.stringify(body).slice(0, 300)}` };
    else {
      const p = Programs.parse(body).programs;
      programs = { ok: true, readAt: p.readAt, readOk: p.ok, readError: p.error, deployed: p.programs };
    }
  } catch (e) {
    programs = { ok: false, error: errorText(e) };
  }
  const services = loadServices(cfg.services, { home: HOME, repo: REPO }).services.map((s) => {
    const a = agentState(s);
    return { name: s.name, loaded: a.loaded, running: a.state === "running", runs: a.runs };
  });
  const fs = statfsSync(HOME);
  return { now, keeper, api, drip, feeds, programs, services, diskFreeBytes: Number(fs.bavail) * Number(fs.bsize) };
}

const PRIORITY = { urgent: "5", high: "4", default: "3" } as const;

/** Pushes one notification; throws if ntfy does not accept it. */
async function push(cfg: Config, n: Notification): Promise<void> {
  const res = await fetch(cfg.ntfy, {
    method: "POST",
    body: n.message,
    headers: { Title: n.title, Priority: PRIORITY[n.severity], Tags: n.tags.join(",") },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`ntfy answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

function loadState(path: string): WatchState {
  return existsSync(path) ? State.parse(JSON.parse(readFileSync(path, "utf8"))) : EMPTY_STATE;
}

function saveState(path: string, state: WatchState): void {
  writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2));
  renameSync(`${path}.tmp`, path);
}

const { values: o } = parseArgs({
  args: Bun.argv.slice(2),
  options: { config: { type: "string", default: join(HOME, ".parallax/v3/watch.json") } },
});
const cfg = Config.parse(JSON.parse(readFileSync(o.config!, "utf8")));
const timing = {
  confirmSecs: cfg.confirmSecs,
  repeatSecs: cfg.repeatHours * 3600,
  heartbeatSecs: cfg.heartbeatHours * 3600,
};
let state = loadState(cfg.state);
let stopping = false;
let lastErrorPush = 0;
process.on("SIGTERM", () => (stopping = true));
process.on("SIGINT", () => (stopping = true));

const commit = run(["git", "-C", REPO, "rev-parse", "--short=12", "HEAD"], { allowFail: true }) || "?";
await push(cfg, {
  title: "Parallax watch started",
  message: `watching ${cfg.feeds.join(", ")} from ${commit}; ${Object.values(state.active).filter((t) => t.lastSent !== null).length} open issue(s) carried over`,
  severity: "default",
  tags: ["eyes"],
});
log(`started at ${commit}; every ${cfg.intervalSecs} s`);

while (!stopping) {
  try {
    const obs = await observe(cfg);
    const found = findings(obs, DEFAULT_LIMITS, state.runs, { upgradeAuthorities: cfg.programs });
    const { send, next } = decide(state, found, obs, timing);
    // Sent in order; the new state is kept only once everything is sent, so a failed push is retried next round.
    for (const n of send) {
      await push(cfg, n);
      log(`sent: ${n.title}`);
    }
    state = next;
    saveState(cfg.state, state);
  } catch (e) {
    // The watchdog itself is failing (a push, or an observation it cannot make): say so, once per reminder period.
    log(`round failed: ${errorText(e)}`);
    const now = Date.now() / 1000;
    if (now - lastErrorPush >= timing.repeatSecs)
      await push(cfg, { title: "Parallax watch failing", message: errorText(e), severity: "high", tags: ["warning"] })
        .then(() => (lastErrorPush = now))
        .catch((pushError) => log(`could not report it: ${errorText(pushError)}`));
  }
  for (let waited = 0; waited < cfg.intervalSecs && !stopping; waited++) await Bun.sleep(1000);
}
log("stopped");
