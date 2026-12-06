// The reading engine, behind its CLI contract only (packages/engine/src/cli.ts):
//   parallax read --spec <specs/HASH.json> --start <YYYY-MM-DDTHH:MM:SSZ> --source <platform:id> --save <dir>
//                 --blobs <specs/blobs>
//   exit 0: exactly one Reading (canonical JSON) on stdout; any other exit: no Reading (75 = try again later,
//   65/66/78 = errors, 64 usage, 1 bug). The verifier treats every non-reading exit alike: retry until its deadline.
//
// The engine runs in its own process group (it forks yt-dlp, ffmpeg and ORT workers). At its deadline, or on
// shutdown, the whole group gets SIGTERM and, if anything is still running `killGraceMs` later, SIGKILL.

import { formatSource, ReadingV2, type Reading, type SourceLocator } from "@parallax/core";
import { join, resolve } from "node:path";

export type ReadJob = {
  specPath: string;
  /** The spec's view blobs (`<sha256>.bin`): the `blobs/` beside the spec file. */
  blobsDir: string;
  /** Window start, epoch ms (whole second). */
  startMs: number;
  /** The stream the round's window is read from (the Round's source, read at read time). */
  source: SourceLocator;
  /** Where the engine archives the segments it used. */
  saveDir: string;
  /** The engine's process group is killed at this epoch ms. */
  deadlineMs: number;
  /** Kills the engine early (shutdown). */
  signal?: AbortSignal;
};

export type EngineOutcome =
  { kind: "reading"; reading: Reading } | { kind: "no-reading"; exitCode: number | null; detail: string };

export interface ReadingEngine {
  read(job: ReadJob): Promise<EngineOutcome>;
}

const REPO = resolve(import.meta.dir, "../../..");

/** `bun packages/engine/src/cli.ts` in this checkout, unless PARALLAX_ENGINE (a command line) says otherwise. */
export function engineCommand(env: Record<string, string | undefined> = process.env): string[] {
  const configured = env.PARALLAX_ENGINE?.trim();
  return configured ? configured.split(/\s+/) : [process.execPath, join(REPO, "packages/engine/src/cli.ts")];
}

const tail = (s: string, n = 1500) => (s.length > n ? "…" + s.slice(-n) : s).trim();

function signalGroup(group: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-group, signal);
  } catch {
    // ESRCH: the whole group has already exited.
  }
}

export class CliEngine implements ReadingEngine {
  constructor(
    readonly command: readonly string[],
    readonly killGraceMs = 5_000,
  ) {}

  async read(job: ReadJob): Promise<EngineOutcome> {
    const start = new Date(job.startMs).toISOString().replace(/\.000Z$/, "Z");
    if (job.deadlineMs <= Date.now())
      return { kind: "no-reading", exitCode: null, detail: "deadline passed before the read" };
    if (job.signal?.aborted) return { kind: "no-reading", exitCode: null, detail: "shutting down" };
    const args = [
      "read",
      "--spec",
      job.specPath,
      "--blobs",
      job.blobsDir,
      "--start",
      start,
      "--source",
      formatSource(job.source),
    ];
    const proc = Bun.spawn([...this.command, ...args, "--save", job.saveDir], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true, // its own process group, so a kill reaches everything it forked
    });
    const group = proc.pid;
    let killedFor: string | null = null;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const kill = (why: string) => {
      if (killedFor) return;
      killedFor = why;
      signalGroup(group, "SIGTERM");
      escalation = setTimeout(() => signalGroup(group, "SIGKILL"), this.killGraceMs);
    };
    const timer = setTimeout(() => kill("deadline"), job.deadlineMs - Date.now());
    const onAbort = () => kill("shutdown");
    job.signal?.addEventListener("abort", onAbort);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (killedFor)
        return { kind: "no-reading", exitCode: null, detail: `killed at the ${killedFor}; ${tail(stderr)}` };
      if (exitCode !== 0) return { kind: "no-reading", exitCode, detail: tail(stderr) };
      try {
        return { kind: "reading", reading: ReadingV2.parse(JSON.parse(stdout)) };
      } catch (e) {
        return { kind: "no-reading", exitCode, detail: `exit 0 without a valid Reading: ${(e as Error).message}` };
      }
    } finally {
      clearTimeout(timer);
      clearTimeout(escalation);
      job.signal?.removeEventListener("abort", onAbort);
      // Reap anything the engine left behind in its group.
      signalGroup(group, "SIGKILL");
    }
  }
}
