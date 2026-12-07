// The live services file and what it renders to: the schema of ~/.parallax/v3/services.json (machine-local; format
// in product/ops/services.example.json), ${HOME}/${REPO} expansion, launchd agent property lists, and how a running
// process is recognised as one of the services. Pure: main.ts does the git, install and launchctl work.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export const LABEL_PREFIX = "dev.parallax.";

export const Service = z.strictObject({
  /** Label suffix and log name. */
  name: z.string().regex(/^[a-z0-9-]+$/),
  /** The command; a first word "bun" runs the deploying bun. Relative paths are relative to the live checkout. */
  command: z.array(z.string().min(1)).min(1),
  env: z.record(z.string(), z.string()).default({}),
  nice: z.int().min(-20).max(20).default(0),
  /** Seconds launchd waits after SIGTERM before SIGKILL (a verifier finishes the step it is in). */
  stopSecs: z.int().positive().default(30),
});
export const Services = z.strictObject({
  /** The live checkout (a git worktree of this repository). */
  live: z.string().min(1),
  /** Where each service's stdout and stderr are appended (<name>.log). */
  logs: z.string().min(1),
  services: z
    .array(Service)
    .min(1)
    .refine((s) => new Set(s.map((x) => x.name)).size === s.length, "service names must be unique"),
});
export type Service = z.infer<typeof Service>;
export type Services = z.infer<typeof Services>;

/** The file's services with ${HOME} and ${REPO} expanded in every path, argument and environment value. */
export function parseServices(json: unknown, vars: { home: string; repo: string }): Services {
  const expand = (s: string) => s.replaceAll("${HOME}", vars.home).replaceAll("${REPO}", vars.repo);
  const raw = Services.parse(json);
  return {
    live: expand(raw.live),
    logs: expand(raw.logs),
    services: raw.services.map((s) => ({
      ...s,
      command: s.command.map(expand),
      env: Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, expand(v)])),
    })),
  };
}

export const loadServices = (path: string, vars: { home: string; repo: string }) =>
  parseServices(JSON.parse(readFileSync(path, "utf8")), vars);

export const label = (s: Service) => `${LABEL_PREFIX}${s.name}`;

/** A command line with each path argument reduced to its last component: started from another directory, or with
 *  relative instead of absolute paths, the same service is still recognised. */
export const shape = (args: readonly string[]) => args.map((a) => a.slice(a.lastIndexOf("/") + 1)).join(" ");

/**
 * The scripts a service runs from the live checkout: its command's arguments that are checkout-relative paths to a
 * source file (absolute paths and expanded ${HOME} or ${REPO} paths name files outside the checkout).
 */
export const checkoutScripts = (s: Service): string[] =>
  s.command.filter((a) => !a.startsWith("/") && !a.startsWith("-") && /\.(ts|js|mjs)$/.test(a));

/** Whether a process's command line (as `ps` prints it) runs this service: its arguments after the program match. */
export function runsService(s: Service, commandLine: string): boolean {
  const tail = shape(s.command.slice(1));
  return tail !== "" && shape(commandLine.trim().split(/\s+/)).endsWith(tail);
}

const xml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * The launchd agent for a service: run from the live checkout, restarted whenever it exits (KeepAlive, at most every
 * 15 s), stopped with SIGTERM and `stopSecs` of grace, niced, both streams appended to its log.
 */
export function plist(
  s: Service,
  cfg: Pick<Services, "live" | "logs">,
  host: { bun: string; path: string; home: string },
) {
  const program = s.command[0] === "bun" ? [host.bun, ...s.command.slice(1)] : s.command;
  const env = { PATH: host.path, HOME: host.home, ...s.env };
  const log = join(cfg.logs, `${s.name}.log`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label(s))}</string>
  <key>ProgramArguments</key>
  <array>
${program.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(cfg.live)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env)
  .map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`)
  .join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>ExitTimeOut</key><integer>${s.stopSecs}</integer>
  <key>Nice</key><integer>${s.nice}</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}
