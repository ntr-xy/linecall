#!/usr/bin/env bun
// Runs the live services (keeper, verifiers, API, and keeping the machine awake) under launchd from a checkout of their
// own, pinned to one commit: editing or rebuilding the development checkout never changes what is running, a crashed
// service restarts by itself (KeepAlive), and a deploy is one command that is easy to repeat or roll back.
//
//   bun product/ops/src/main.ts [--sha <commit>] [--services <file>] [--only a,b]   check out, install, write agents, (re)start
//   bun product/ops/src/main.ts status [--services <file>]                          what launchd runs, and from which commit
//   bun product/ops/src/main.ts stop --only a,b [--services <file>]                 unload agents (they stay stopped)
//
// The services file (default ~/.parallax/v3/services.json; format in product/ops/services.example.json) is
// machine-local: it names key files and data directories, so it is not committed. Its strings may use ${HOME} and
// ${REPO} (this development checkout, where .keys/, .env and models/ live). A service whose command line is already
// running outside launchd (a nohup start, a second deploy) is refused: two keepers or two copies of one verifier would
// race.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { agentState, run, UID } from "./launchd";
import { checkoutScripts, label, loadServices, plist, runsService, type Service, type Services } from "./services";

const REPO = resolve(import.meta.dir, "../../..");
const HOME = homedir();
const AGENTS = join(HOME, "Library/LaunchAgents");

const plistPath = (s: Service) => join(AGENTS, `${label(s)}.plist`);

/** Processes running this service's command line other than launchd's own instance of it. */
function strays(s: Service): { pid: number; command: string }[] {
  const own = agentState(s).pid;
  return run(["ps", "-axo", "pid=,command="])
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), command: m[2]! }))
    .filter((p) => p.pid !== own && p.pid !== process.pid && runsService(s, p.command));
}

/** The live checkout at `sha`, with dependencies, the runtime toolchain, the RPC configuration and the models. */
function checkout(cfg: Services, sha: string): void {
  const commit = run(["git", "-C", REPO, "rev-parse", "--verify", `${sha}^{commit}`]);
  // Before anything moves: every script any service runs must exist at that commit, not only the chosen ones. Every
  // service runs from this one checkout, so one left running on a path the commit moved would crash-loop at its next
  // restart (the watchdog among them) once the checkout moves.
  const missing = cfg.services.flatMap((s) =>
    checkoutScripts(s)
      .filter((path) => spawnSync("git", ["-C", REPO, "cat-file", "-e", `${commit}:${path}`]).status !== 0)
      .map((path) => `  ${s.name}: ${path}`),
  );
  if (missing.length > 0)
    throw new Error(
      `these services run scripts that ${commit.slice(0, 12)} does not have (fix the services file):\n${missing.join("\n")}`,
    );
  if (!existsSync(cfg.live)) run(["git", "-C", REPO, "worktree", "add", "--detach", cfg.live, commit]);
  else {
    const dirty = run(["git", "-C", cfg.live, "status", "--porcelain", "--untracked-files=no"]);
    if (dirty !== "") throw new Error(`the live checkout ${cfg.live} has local changes; refusing to move it`);
    run(["git", "-C", cfg.live, "checkout", "--detach", commit]);
  }
  run([process.execPath, "install", "--frozen-lockfile"], { cwd: cfg.live });
  // The engine runs only its pinned, checksummed yt-dlp and deno from the checkout's own .tools/bin.
  run(["scripts/install-toolchain.sh", "--runtime"], { cwd: cfg.live });
  // Untracked, machine-local inputs: the RPC endpoints (.env; copyFile keeps its private mode) and the models.
  copyFileSync(join(REPO, ".env"), join(cfg.live, ".env"));
  for (const f of readdirSync(join(REPO, "models")).filter((f) => f.endsWith(".onnx"))) {
    const to = join(cfg.live, "models", f);
    if (!existsSync(to)) symlinkSync(join(REPO, "models", f), to);
  }
  console.log(`live checkout ${cfg.live} at ${commit.slice(0, 12)}`);
}

/**
 * Unloads the agent (SIGTERM, then SIGKILL after its stopSecs) and waits until launchd has let go of it: bootout returns
 * before the unload completes, and a bootstrap meanwhile fails ("Bootstrap failed: 5").
 */
function unload(s: Service): void {
  if (!agentState(s).loaded) return;
  run(["launchctl", "bootout", `gui/${UID}/${label(s)}`], { allowFail: true });
  const deadline = Date.now() + (s.stopSecs + 15) * 1000;
  while (agentState(s).loaded) {
    if (Date.now() > deadline) throw new Error(`${label(s)} did not unload within ${s.stopSecs + 15} s`);
    Bun.sleepSync(500);
  }
}

function start(cfg: Services, chosen: Service[]): void {
  mkdirSync(cfg.logs, { recursive: true });
  mkdirSync(AGENTS, { recursive: true });
  const conflicts = chosen.flatMap((s) => strays(s).map((p) => `  ${s.name}: ${p.pid} ${p.command}`));
  if (conflicts.length > 0)
    throw new Error(`already running outside launchd; stop these first (SIGTERM):\n${conflicts.join("\n")}`);
  for (const s of chosen) {
    writeFileSync(
      plistPath(s),
      plist(s, cfg, { bun: process.execPath, path: process.env.PATH ?? "/usr/bin:/bin", home: HOME }),
    );
    // Unload first (SIGTERM, then launchd waits stopSecs), so the new plist and the new checkout are what runs.
    unload(s);
    run(["launchctl", "bootstrap", `gui/${UID}`, plistPath(s)]);
    console.log(`started ${label(s)}`);
  }
}

function status(cfg: Services): void {
  const commit = existsSync(cfg.live) ? run(["git", "-C", cfg.live, "rev-parse", "--short=12", "HEAD"]) : "(none)";
  console.log(`live checkout ${cfg.live} at ${commit}`);
  for (const s of cfg.services) {
    const a = agentState(s);
    console.log(
      `${s.name.padEnd(12)} ` +
        (a.loaded
          ? `${a.state}, pid ${a.pid ?? "-"}, runs ${a.runs ?? "?"}${a.lastExit ? `, last exit ${a.lastExit}` : ""}`
          : "not loaded"),
    );
  }
}

const argv = Bun.argv.slice(2);
const verb = argv[0] && !argv[0].startsWith("--") ? argv.shift()! : "deploy";
const { values: o } = parseArgs({
  args: argv,
  options: {
    sha: { type: "string", default: "HEAD" },
    services: { type: "string", default: join(HOME, ".parallax/v3/services.json") },
    only: { type: "string" },
  },
});
const cfg = loadServices(o.services!, { home: HOME, repo: REPO });
const only = o.only?.split(",").map((x) => x.trim());
for (const n of only ?? []) if (!cfg.services.some((s) => s.name === n)) throw new Error(`no service ${n}`);
const chosen = cfg.services.filter((s) => !only || only.includes(s.name));

switch (verb) {
  case "deploy":
    checkout(cfg, o.sha!);
    start(cfg, chosen);
    status(cfg);
    break;
  case "status":
    status(cfg);
    break;
  case "stop":
    if (!only) throw new Error("stop needs --only (which services)");
    for (const s of chosen) {
      unload(s);
      console.log(`stopped ${label(s)}`);
    }
    break;
  default:
    throw new Error(`unknown command ${verb} (deploy, status, stop)`);
}
