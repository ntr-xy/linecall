// CliEngine against stand-in engine processes speaking the `parallax read` contract.

import { canonicalize } from "@parallax/core";
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliEngine } from "../src/engine";
import { fixture } from "./fixtures";

const dir = mkdtempSync(join(tmpdir(), "verifier-engine-"));
function standIn(body: string, killGraceMs?: number): CliEngine {
  const path = join(dir, `${crypto.randomUUID()}.ts`);
  writeFileSync(path, body);
  return new CliEngine([process.execPath, path], killGraceMs);
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const job = (deadlineMs = Date.now() + 10_000) => ({
  specPath: "specs/x.json",
  blobsDir: "specs/blobs",
  startMs: 1_796_341_020_000,
  source: { platform: "youtube" as const, id: "ErHJBXTmm2Q" },
  saveDir: join(dir, "save"),
  deadlineMs,
});

test("exit 0 with a Reading on stdout; the contract's arguments are passed", async () => {
  const reading = fixture().ok;
  const engine = standIn(`
    const args = process.argv.slice(2);
    if (args.join(" ") !== "read --spec specs/x.json --blobs specs/blobs --start 2026-12-03T23:37:00Z --source youtube:ErHJBXTmm2Q --save ${join(dir, "save")}") {
      console.error("bad args " + args.join(" ")); process.exit(64);
    }
    process.stdout.write(${JSON.stringify(canonicalize(reading))} + "\\n");`);
  expect(await engine.read(job())).toEqual({ kind: "reading", reading });
});

test("a non-zero exit is no Reading, with the end of stderr", async () => {
  const engine = standIn(`console.error("parallax: not ready; retry after …"); process.exit(75);`);
  const out = await engine.read(job());
  expect(out).toMatchObject({ kind: "no-reading", exitCode: 75 });
  expect(out.kind === "no-reading" && out.detail).toContain("not ready");
});

test("exit 0 without a valid Reading is no Reading", async () => {
  const engine = standIn(`console.log(JSON.stringify({ schema: 1 }));`);
  expect(await engine.read(job())).toMatchObject({ kind: "no-reading", exitCode: 0 });
});

test("the engine is killed at the deadline", async () => {
  const engine = standIn(`await Bun.sleep(30_000);`);
  const started = Date.now();
  const out = await engine.read(job(Date.now() + 300));
  expect(out).toMatchObject({ kind: "no-reading", exitCode: null });
  expect(Date.now() - started).toBeLessThan(5_000);
});

test("the deadline kills the engine's whole process group, escalating to SIGKILL for what ignores SIGTERM", async () => {
  const pidFile = join(dir, `${crypto.randomUUID()}.pid`);
  // Ignores SIGTERM, and forks a child (in its process group) that ignores it too.
  const engine = standIn(
    `process.on("SIGTERM", () => {});
     const child = Bun.spawn([process.execPath, "-e", 'process.on("SIGTERM", () => {}); await Bun.sleep(60_000)'], {
       stdio: ["ignore", "ignore", "ignore"],
     });
     await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
     await Bun.sleep(60_000);`,
    300,
  );
  const started = Date.now();
  const out = await engine.read(job(Date.now() + 1_000));
  expect(out).toMatchObject({ kind: "no-reading", exitCode: null });
  expect(out.kind === "no-reading" && out.detail).toContain("deadline");
  expect(Date.now() - started).toBeLessThan(4_000);
  const child = Number(await Bun.file(pidFile).text());
  await Bun.sleep(100);
  expect(alive(child)).toBe(false);
});

test("shutdown kills a running engine", async () => {
  const engine = standIn(`await Bun.sleep(30_000);`);
  const shutdown = new AbortController();
  setTimeout(() => shutdown.abort(), 200);
  const out = await engine.read({ ...job(), signal: shutdown.signal });
  expect(out.kind === "no-reading" && out.detail).toContain("shutdown");
});

test("whatever the engine leaves running in its process group is reaped when it exits", async () => {
  const pidFile = join(dir, `${crypto.randomUUID()}.pid`);
  const engine = standIn(
    `const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60_000)"], { stdio: ["ignore", "ignore", "ignore"] });
     child.unref();
     await Bun.write(${JSON.stringify(pidFile)}, String(child.pid));
     process.exit(75);`,
  );
  const out = await engine.read(job());
  expect(out).toMatchObject({ kind: "no-reading", exitCode: 75 });
  const child = Number(await Bun.file(pidFile).text());
  await Bun.sleep(100);
  expect(alive(child)).toBe(false);
});
