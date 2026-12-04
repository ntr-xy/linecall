// Running a tool to completion with a deadline. Every subprocess the engine starts is bounded: a hung tool must end
// the read with an error, never stall a verifier.
//
// The tool runs in its own process group and the deadline kills the whole group: the pinned yt-dlp is a PyInstaller
// one-file binary whose bootloader forks the real interpreter, and killing only the parent leaves that child running
// (still querying YouTube, still holding our pipes open). Long-running pipelines (the decoder) manage their own
// process but register it here too.
//
// Because those groups are not the engine's own, a signal to the engine's group would not reach them: the CLI calls
// exitOnSignals(), so SIGTERM, SIGINT or SIGHUP kills every live child (tool groups and the decoder) before the engine
// exits. An engine killed outright (SIGKILL) cannot do that, so each tool group carries its own deadline: a watchdog
// in the group kills it ORPHAN_GRACE_MS after the engine's deadline. (The decoder needs none: with the engine gone,
// its stdin ends and its stdout has no reader.)

export class ToolFailure extends Error {
  override name = "ToolFailure";
}

export type ToolResult = { code: number; stdout: Uint8Array; stderr: string };

/** Live children: pid -> whether it leads its own process group. */
const live = new Map<number, boolean>();

/** Register a child the engine started, until `exited` settles. */
export function trackChild(pid: number, ownGroup: boolean, exited: Promise<unknown>): void {
  live.set(pid, ownGroup);
  void exited.finally(() => live.delete(pid));
}

function kill(pid: number, ownGroup: boolean): void {
  try {
    process.kill(ownGroup ? -pid : pid, "SIGKILL");
  } catch {
    // ESRCH: already gone, which is the outcome wanted.
  }
}

/** Kill every live child (and its group). */
export function killChildren(): void {
  for (const [pid, ownGroup] of live) kill(pid, ownGroup);
}

/** On SIGTERM, SIGINT or SIGHUP, kill every live child, then exit with 128 + the signal number. */
export function exitOnSignals(): void {
  for (const [signal, n] of [
    ["SIGTERM", 15],
    ["SIGINT", 2],
    ["SIGHUP", 1],
  ] as const)
    process.on(signal, () => {
      killChildren();
      process.exit(128 + n);
    });
}

/** How long past the engine's deadline a tool group's own watchdog kills it, should the engine have died. */
export const ORPHAN_GRACE_MS = 2000;

/** Run `cmd` and collect its output. ToolFailure if it cannot start or its process group outlives `timeoutMs`. */
export async function runTool(
  cmd: string[],
  opts: { timeoutMs: number; env?: Record<string, string | undefined> },
): Promise<ToolResult> {
  const bin = Bun.which(cmd[0]!, { PATH: (opts.env ? opts.env.PATH : process.env.PATH) ?? "" });
  if (!bin) throw new ToolFailure(`${cmd[0]} could not start: not found`);
  // The group's own deadline: a watchdog in the group, holding none of the tool's pipes (and, being a fresh shell, not
  // carrying the tool's arguments), that kills the group; then the shell becomes the tool.
  const deadline = ((opts.timeoutMs + ORPHAN_GRACE_MS) / 1000).toFixed(3);
  const watchdog = `(exec /bin/sh -c '/bin/sleep ${deadline}; kill -KILL 0') </dev/null >/dev/null 2>&1 &`;
  let proc;
  try {
    proc = Bun.spawn(["/bin/sh", "-c", `${watchdog} exec "$@"`, "sh", bin, ...cmd.slice(1)], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true, // its own process group, so the deadline reaches every process it forks
      ...(opts.env ? { env: opts.env } : {}),
    });
  } catch (e) {
    throw new ToolFailure(`${cmd[0]} could not start: ${(e as Error).message}`);
  }
  const group = proc.pid;
  const done = Promise.withResolvers<void>();
  trackChild(group, true, done.promise);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill(group, true);
  }, opts.timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).bytes(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) throw new ToolFailure(`${cmd[0]} did not finish within ${opts.timeoutMs} ms`);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    kill(group, true); // reap anything the tool left behind
    done.resolve();
  }
}
