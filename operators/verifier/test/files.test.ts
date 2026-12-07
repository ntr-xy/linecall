import { Keypair } from "@solana/web3.js";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadKey, privateDir } from "../src/files";

const dir = mkdtempSync(join(tmpdir(), "verifier-files-"));
const mode = (p: string) => statSync(p).mode & 0o777;

test("a key file others can read is refused; a private one loads", () => {
  const kp = Keypair.generate();
  const path = join(dir, "key.json");
  writeFileSync(path, JSON.stringify(Array.from(kp.secretKey)));
  for (const open of [0o644, 0o640, 0o604, 0o660]) {
    chmodSync(path, open);
    expect(() => loadKey(path)).toThrow(/lets others read it/);
  }
  chmodSync(path, 0o600);
  expect(loadKey(path).publicKey.equals(kp.publicKey)).toBe(true);
});

test("the data directory and its files are tightened to the owner", () => {
  const data = join(dir, "data");
  mkdirSync(join(data, "archive"), { recursive: true, mode: 0o755 });
  writeFileSync(join(data, "verifier.sqlite"), "x", { mode: 0o644 });
  privateDir(data);
  expect([mode(data), mode(join(data, "archive")), mode(join(data, "verifier.sqlite"))]).toEqual([0o700, 0o700, 0o600]);
  privateDir(join(dir, "fresh", "nested"));
  expect(mode(join(dir, "fresh", "nested"))).toBe(0o700);
});
