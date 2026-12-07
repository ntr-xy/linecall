import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineLock } from "../src/lock";

const holder = join(import.meta.dir, "../src/lock.ts");

test("one holder across processes; a killed holder releases it", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "verifier-lock-")), "engine.lock");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { MachineLock } = await import(${JSON.stringify(holder)});
       if (!new MachineLock(${JSON.stringify(path)}).tryAcquire()) process.exit(3);
       console.log("held"); await Bun.sleep(60_000);`,
    ],
    { stdout: "pipe" },
  );
  const reader = child.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");

  const lock = new MachineLock(path, 20);
  expect(lock.tryAcquire()).toBeNull();
  expect(await lock.acquire(Date.now() + 100)).toBeNull();

  child.kill("SIGKILL");
  await child.exited;
  const held = await lock.acquire(Date.now() + 2_000);
  expect(held).not.toBeNull();
  // Within one process too, a second open of the file cannot take it while held.
  expect(new MachineLock(path).tryAcquire()).toBeNull();
  held!.release();
  expect(new MachineLock(path).tryAcquire()).not.toBeNull();
});
