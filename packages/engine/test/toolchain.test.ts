// The YouTube source runs only the pinned yt-dlp and deno from .tools/bin, at the versions scripts/toolchain.env pins;
// and ORT refuses a process whose dynamic loader could map other libraries than the pinned ones.

import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineRefusal } from "../src/errors";
import { checkOrt } from "../src/ort";
import { pinnedSourceTools, readPins, toolchainTriple } from "../src/toolchain";

const REPO = join(import.meta.dir, "../../..");

/**
 * A repo with fake .tools/bin/{yt-dlp,deno} that report the given versions, and toolchain.env pins of their bytes
 * (or of other bytes, with `wrongSha`).
 */
async function fakeRepo(reported: { ytDlp?: string; deno?: string }, wrongSha?: "yt-dlp" | "deno"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "parallax-tools-"));
  await mkdir(join(dir, "scripts"));
  await mkdir(join(dir, ".tools/bin"), { recursive: true });
  const shas: Record<string, string> = {};
  const script = async (name: string, out: string | undefined) => {
    const text = `#!/bin/sh\necho '${out}'\n`;
    shas[name] = new Bun.CryptoHasher("sha256").update(name === wrongSha ? `${text}#` : text).digest("hex");
    if (out === undefined) return;
    await Bun.write(join(dir, ".tools/bin", name), text);
    await chmod(join(dir, ".tools/bin", name), 0o755);
  };
  await script("yt-dlp", reported.ytDlp);
  await script("deno", reported.deno);
  const t = toolchainTriple();
  await Bun.write(
    join(dir, "scripts/toolchain.env"),
    `# pins\nYTDLP_VERSION=2026.10.26\nYTDLP_SHA256_${t}=${shas["yt-dlp"]}\nDENO_VERSION=2.9.8\nDENO_BIN_SHA256_${t}=${shas.deno}\n`,
  );
  return dir;
}

test("pins come from scripts/toolchain.env", async () => {
  const pins = await readPins(join(REPO, "scripts/toolchain.env"));
  expect(pins.YTDLP_VERSION).toBe("2026.10.26");
  expect(pins.DENO_VERSION).toBe("2.9.8");
});

test("the pinned tools at the pinned versions are accepted", async () => {
  const repo = await fakeRepo({ ytDlp: "2026.10.26", deno: "deno 2.9.8 (stable, release, aarch64-apple-darwin)" });
  expect(await pinnedSourceTools(repo)).toEqual({
    ytDlp: join(repo, ".tools/bin/yt-dlp"),
    deno: join(repo, ".tools/bin/deno"),
    ytDlpVersion: "2026.10.26",
    denoVersion: "2.9.8",
  });
});

test("any other version, or a missing tool, is refused", async () => {
  const deno = "deno 2.9.8 (stable, release, aarch64-apple-darwin)";
  await expect(pinnedSourceTools(await fakeRepo({ ytDlp: "2026.11.01", deno }))).rejects.toThrow(/reports 2026.11.01/);
  await expect(pinnedSourceTools(await fakeRepo({ ytDlp: "2026.10.26", deno: "deno 2.9.9 (stable)" }))).rejects.toThrow(
    EngineRefusal,
  );
  await expect(pinnedSourceTools(await fakeRepo({ deno }))).rejects.toThrow(/missing/);
});

test("tools whose bytes differ from the pinned sha256 are refused, whatever version they report", async () => {
  const ok = { ytDlp: "2026.10.26", deno: "deno 2.9.8 (stable, release, aarch64-apple-darwin)" };
  await expect(pinnedSourceTools(await fakeRepo(ok, "yt-dlp"))).rejects.toThrow(/yt-dlp has sha256 .* pins/);
  await expect(pinnedSourceTools(await fakeRepo(ok, "deno"))).rejects.toThrow(/deno has sha256 .* pins/);
});

test(
  "the installed tools match scripts/toolchain.env",
  async () => {
    // yt-dlp is a one-file binary that unpacks itself on every start: slow under load.
    const tools = await pinnedSourceTools(REPO);
    expect([tools.ytDlpVersion, tools.denoVersion]).toEqual(["2026.10.26", "2.9.8"]);
  },
  120_000,
);

const saved = process.env.DYLD_INSERT_LIBRARIES;
afterEach(() => {
  if (saved === undefined) delete process.env.DYLD_INSERT_LIBRARIES;
  else process.env.DYLD_INSERT_LIBRARIES = saved;
});

test("ORT is refused when the dynamic loader can be redirected", async () => {
  await checkOrt("1.31.1");
  process.env.DYLD_INSERT_LIBRARIES = "/tmp/other.dylib";
  await expect(checkOrt("1.31.1")).rejects.toThrow(/DYLD_INSERT_LIBRARIES set/);
});
