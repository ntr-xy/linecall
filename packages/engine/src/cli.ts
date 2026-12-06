#!/usr/bin/env bun
// parallax: the reading engine's command line.
//
//   parallax read --spec specs/<hash>.json --start <ISO-8601 UTC> --source <platform>:<id>
//                 [--segments <capture dir>] [--save <dir>] [--models <dir>] [--blobs <dir>] [--ip 4|6]
//
// --source is the stream to read (the round's source locator); the spec says only how. A capture (--segments) must
// be of that stream.
//   parallax spec add <file.json>
//
// `read` prints exactly one Reading (canonical JSON) on stdout when the window has one: ok, or a failure status the
// feed positively showed (errors.ts). Diagnostics go to stderr. Exit codes:
//   0   a Reading was printed (any status)
//   64  usage
//   65  the feed contradicts itself (FeedInconsistent); no Reading
//   66  a local capture lacks the window or is not its segments (CaptureIncomplete); no Reading
//   75  try again later: the window has not finished, this machine could not reach the feed, or the read did not
//       finish by its deadline (deadline.ts); no Reading
//   78  this machine cannot run the spec as pinned (ffmpeg, ORT, model, a view blob missing, not the pinned bytes or
//       malformed, unsupported kind, or not the pinned yt-dlp and deno from scripts/toolchain.env), or the spec is
//       superseded (written for an earlier spec schema); no Reading
//   1   anything else (a bug); no Reading
// A YouTube window cannot be timed (exit 75, by design; src/time-guard.ts) if it ended more than 10 min before the
// live edge, or if no client lists the stream at least 50 min deep (a stream younger than that).

import {
  canonicalize,
  decodeSpec,
  encodeSpec,
  parseSource,
  SourceError,
  SupersededSpec,
  type SourceLocator,
} from "@parallax/core";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Deadline, READ_BUDGET_MS } from "./deadline";
import { DirectorySource, writeCapture } from "./directory-source";
import { Engine } from "./engine";
import {
  CaptureIncomplete,
  EngineRefusal,
  FeedInconsistent,
  ReadTimedOut,
  SourceUnreachable,
  WindowNotReady,
} from "./errors";
import type { SegmentSource } from "./pipeline";
import type { FetchedSegment } from "./segment";
import { exitOnSignals, killChildren } from "./proc";
import { parseRfc3339Ms } from "./time";
import { pinnedSourceTools } from "./toolchain";
import { cliTransport, YouTubeSource } from "./youtube";

const REPO = resolve(import.meta.dir, "../../..");
const log = (line: string) => process.stderr.write(`parallax: ${line}\n`);

class UsageError extends Error {}

const USAGE = `usage:
  parallax read --spec <specs/HASH.json> --start <YYYY-MM-DDTHH:MM:SSZ> --source <platform>:<id>
                [--segments <capture dir>] [--save <dir>] [--models <dir>] [--blobs <dir>] [--ip 4|6]
  parallax spec add <file.json> [--dir <specs dir>]`;

/** Strict UTC ISO-8601 to the second (windows start on whole seconds), never read in a local time zone. */
export function parseStart(s: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(s))
    throw new UsageError(`--start must be a whole UTC second, YYYY-MM-DDTHH:MM:SSZ: ${s}`);
  try {
    return parseRfc3339Ms(s);
  } catch (e) {
    throw new UsageError(`--start: ${(e as Error).message}`);
  }
}

async function read(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      spec: { type: "string" },
      start: { type: "string" },
      source: { type: "string" },
      segments: { type: "string" },
      save: { type: "string" },
      models: { type: "string", default: join(REPO, "models") },
      blobs: { type: "string", default: join(REPO, "specs/blobs") },
      ip: { type: "string", default: "4" },
    },
  });
  const deadline = Deadline.after(READ_BUDGET_MS);
  if (!values.spec || !values.start || !values.source) throw new UsageError("read needs --spec, --start and --source");
  if (values.ip !== "4" && values.ip !== "6") throw new UsageError("--ip must be 4 or 6");
  const startMs = parseStart(values.start);
  let locator: SourceLocator;
  try {
    locator = parseSource(values.source);
  } catch (e) {
    if (e instanceof SourceError) throw new UsageError(`--source: ${e.message}`);
    throw e;
  }
  const spec = decodeSpec(await Bun.file(values.spec).bytes());
  const engine = await Engine.create(spec, { modelsDir: values.models, blobsDir: values.blobs, log });

  let source: SegmentSource;
  if (values.segments) source = await DirectorySource.open(values.segments, locator, spec.spec.source.rung);
  else {
    const tools = await pinnedSourceTools(REPO);
    log(`yt-dlp ${tools.ytDlpVersion} (${tools.ytDlp}), deno ${tools.denoVersion} (${tools.deno})`);
    source = new YouTubeSource(locator, spec.spec.source.rung, {
      transport: cliTransport({ tools, family: Number(values.ip) as 4 | 6 }),
      log,
    });
  }
  const saved: FetchedSegment[] = [];
  if (values.save) source = recording(source, saved);

  let reading;
  try {
    reading = await engine.read(startMs, source, deadline);
  } finally {
    // Nothing the read started outlives it (a stage abandoned at the deadline may still have a tool running).
    killChildren();
  }
  if (values.save) {
    await writeCapture(values.save, locator, saved);
    log(`saved ${saved.length} segments to ${values.save}`);
  }
  process.stdout.write(canonicalize(reading) + "\n");
  return 0;
}

/** A source that also keeps every segment it serves. */
function recording(source: SegmentSource, into: FetchedSegment[]): SegmentSource {
  return {
    description: source.description,
    locator: source.locator,
    plan: (range) => source.plan(range),
    fetch: async (seg) => {
      const s = await source.fetch(seg);
      into.push(s);
      return s;
    },
  };
}

async function specAdd(args: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { dir: { type: "string", default: join(REPO, "specs") } },
  });
  if (positionals.length !== 1) throw new UsageError("spec add takes one file");
  const { bytes, hash } = encodeSpec(await Bun.file(positionals[0]!).json());
  await mkdir(values.dir, { recursive: true });
  const dest = join(values.dir, `${hash}.json`);
  await Bun.write(dest, bytes);
  log(`wrote ${dest}`);
  process.stdout.write(`${hash}\n`);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  try {
    const [cmd, sub, ...rest] = argv;
    if (cmd === "read") return await read(argv.slice(1));
    if (cmd === "spec" && sub === "add") return await specAdd(rest);
    throw new UsageError(cmd ? `unknown command: ${argv.slice(0, 2).join(" ")}` : "no command");
  } catch (e) {
    if (e instanceof UsageError || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      log((e as Error).message);
      process.stderr.write(USAGE + "\n");
      return 64;
    }
    if (e instanceof WindowNotReady) {
      log(`${e.message}; retry after ${new Date(e.retryAfterMs).toISOString()}`);
      return 75;
    }
    if (e instanceof ReadTimedOut) {
      log(`this machine was too slow (no reading): ${e.message}`);
      return 75;
    }
    if (e instanceof SourceUnreachable) {
      log(`could not reach the feed from this machine (no reading): ${e.message}`);
      return 75;
    }
    if (e instanceof FeedInconsistent) {
      log(`the feed contradicts itself (no reading): ${e.message}`);
      return 65;
    }
    if (e instanceof CaptureIncomplete) {
      log(`the capture cannot provide the window (no reading): ${e.message}`);
      return 66;
    }
    if (e instanceof EngineRefusal || e instanceof SupersededSpec) {
      log(`refusing: ${e.message}`);
      return 78;
    }
    log(`error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    return 1;
  }
}

// Set the exit code and let the process end on its own, so stdout is drained, never cut off.
if (import.meta.main) {
  exitOnSignals();
  process.exitCode = await main(Bun.argv.slice(2));
}
