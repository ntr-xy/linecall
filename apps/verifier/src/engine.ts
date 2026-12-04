// The reading engine, behind its CLI contract only (packages/engine/src/cli.ts):
//   parallax read --spec <specs/HASH.json> --start <YYYY-MM-DDTHH:MM:SSZ> --save <dir>
//   exit 0: exactly one Reading (canonical JSON) on stdout; any other exit: no Reading (75 = try again later,
//   65/66/78 = errors, 64 usage, 1 bug). The verifier treats every non-reading exit alike: retry until its deadline.

import { ReadingV1, type Reading } from "@parallax/core";
import { join, resolve } from "node:path";

export type ReadJob = {
  specPath: string;
  /** Window start, epoch ms (whole second). */
  startMs: number;
  /** Where the engine archives the segments it used. */
  saveDir: string;
  /** The engine is killed at this epoch ms. */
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

export class CliEngine implements ReadingEngine {
  constructor(readonly command: readonly string[]) {}

  async read(job: ReadJob): Promise<EngineOutcome> {
    const start = new Date(job.startMs).toISOString().replace(/\.000Z$/, "Z");
    const timeoutMs = job.deadlineMs - Date.now();
    if (timeoutMs <= 0) return { kind: "no-reading", exitCode: null, detail: "deadline passed before the read" };
    const proc = Bun.spawn([...this.command, "read", "--spec", job.specPath, "--start", start, "--save", job.saveDir], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
      killSignal: "SIGTERM",
      ...(job.signal ? { signal: job.signal } : {}),
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (proc.signalCode)
      return {
        kind: "no-reading",
        exitCode: null,
        detail: `killed by ${proc.signalCode} (deadline or shutdown); ${tail(stderr)}`,
      };
    if (exitCode !== 0) return { kind: "no-reading", exitCode, detail: tail(stderr) };
    try {
      return { kind: "reading", reading: ReadingV1.parse(JSON.parse(stdout)) };
    } catch (e) {
      return { kind: "no-reading", exitCode, detail: `exit 0 without a valid Reading: ${(e as Error).message}` };
    }
  }
}
