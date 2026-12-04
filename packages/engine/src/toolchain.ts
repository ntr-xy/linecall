// The pinned segment-source tools: yt-dlp and the JS runtime it solves YouTube's challenges with.
//
// scripts/toolchain.env is the single owner of their versions; scripts/install-toolchain.sh installs them into
// .tools/bin. The YouTube source refuses to run any other binary or version: what a resolution returns (formats,
// statuses, error texts) is only interpreted for the yt-dlp whose source the classification was written against.

import { join } from "node:path";
import { EngineRefusal } from "./errors";
import { runTool, ToolFailure } from "./proc";

export type SourceTools = { ytDlp: string; deno: string; ytDlpVersion: string; denoVersion: string };

/** KEY=VALUE pins from a toolchain.env file (comments and blank lines ignored). */
export async function readPins(file: string): Promise<Record<string, string>> {
  const pins: Record<string, string> = {};
  for (const line of (await Bun.file(file).text()).split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) pins[m[1]!] = m[2]!;
  }
  return pins;
}

/** The pinned tools in `<repo>/.tools/bin`, verified to report the pinned versions; EngineRefusal otherwise. */
export async function pinnedSourceTools(repo: string): Promise<SourceTools> {
  const pins = await readPins(join(repo, "scripts/toolchain.env"));
  const want = { ytDlp: pins.YTDLP_VERSION, deno: pins.DENO_VERSION };
  if (!want.ytDlp || !want.deno) throw new EngineRefusal("scripts/toolchain.env pins no YTDLP_VERSION or DENO_VERSION");
  const bin = join(repo, ".tools/bin");
  const ytDlp = join(bin, "yt-dlp");
  const deno = join(bin, "deno");
  const ytDlpVersion = (await version([ytDlp, "--ignore-config", "--version"])).trim();
  if (ytDlpVersion !== want.ytDlp)
    throw new EngineRefusal(
      `${ytDlp} reports ${ytDlpVersion}, the pinned yt-dlp is ${want.ytDlp} (scripts/install-toolchain.sh)`,
    );
  const denoVersion = (await version([deno, "--version"])).match(/^deno (\S+) /)?.[1] ?? "unknown";
  if (denoVersion !== want.deno)
    throw new EngineRefusal(
      `${deno} reports ${denoVersion}, the pinned deno is ${want.deno} (scripts/install-toolchain.sh)`,
    );
  return { ytDlp, deno, ytDlpVersion, denoVersion };
}

async function version(cmd: string[]): Promise<string> {
  try {
    const r = await runTool(cmd, { timeoutMs: 60_000 });
    if (r.code !== 0) throw new EngineRefusal(`${cmd[0]} --version exited ${r.code}: ${r.stderr.trim()}`);
    return new TextDecoder().decode(r.stdout);
  } catch (e) {
    if (e instanceof ToolFailure) throw new EngineRefusal(`${cmd[0]}: ${e.message} (scripts/install-toolchain.sh)`);
    throw e;
  }
}
