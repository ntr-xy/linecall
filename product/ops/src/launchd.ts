// Commands and launchd's view of an agent, shared by the deploy CLI and the watchdog.

import { spawnSync } from "node:child_process";
import { label, type Service } from "./services";

export const UID = process.getuid!();

/** Runs a command; its trimmed stdout. Throws on a non-zero exit unless `allowFail`. */
export function run(cmd: string[], opts: { cwd?: string; allowFail?: boolean } = {}): string {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: opts.cwd, encoding: "utf8" });
  if (r.status !== 0 && !opts.allowFail)
    throw new Error(`${cmd.join(" ")} failed (${r.status}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

export type AgentState = {
  loaded: boolean;
  /** launchd's state ("running", "not running", "SIGTERMed", …); null when not loaded. */
  state: string | null;
  pid: number | null;
  /** How many times launchd has started it since it was loaded. */
  runs: number | null;
  lastExit: string | null;
};

/** launchd's view of a service's agent (`launchctl print`). */
export function agentState(s: Service): AgentState {
  const out = run(["launchctl", "print", `gui/${UID}/${label(s)}`], { allowFail: true });
  const field = (name: string) => new RegExp(`^\\s*${name} = (.*)$`, "m").exec(out)?.[1] ?? null;
  const state = field("state");
  const pid = field("pid");
  const runs = field("runs");
  return {
    loaded: state !== null,
    state,
    pid: pid === null ? null : Number(pid),
    runs: runs === null ? null : Number(runs),
    lastExit: field("last exit code"),
  };
}
