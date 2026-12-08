// A drip that cannot read the chain at boot: the API starts anyway, the drip refuses as chainUnavailable (503 with a
// Retry-After) and opens on a later try; closing stops the tries and closes an open that completes after it. Another
// process holding the database's drip is an error, never retried: the drip refuses as dripDisabled.

import { PublicKey } from "@solana/web3.js";
import { expect, test } from "bun:test";
import { DripLocked, DripRefused, type Drip } from "../src/drip";
import { OpeningDrip } from "../src/drip-opening";
import { lineLogger } from "../src/log";

const quiet = { info() {}, warn() {}, error() {} };

test("refuses until the chain answers, then serves; a closed drip stops trying", async () => {
  let attempts = 0;
  let started = 0;
  const fake = {
    wallet: PublicKey.default,
    pool: PublicKey.default,
    start: () => void started++,
    close() {},
    status: () => ({ fake: "status" }),
    request: async () => ({ fake: "sent" }),
  } as unknown as Drip;
  const drip = new OpeningDrip(
    async () => {
      if (++attempts === 1) throw new Error("rpc down");
      return fake;
    },
    quiet,
    30,
    5,
  );
  await Bun.sleep(1);
  let refused: unknown;
  try {
    drip.status();
  } catch (e) {
    refused = e;
  }
  expect(refused).toBeInstanceOf(DripRefused);
  expect([(refused as DripRefused).status, (refused as DripRefused).code]).toEqual([503, "chainUnavailable"]);
  expect((refused as DripRefused).retryAfter).toBeGreaterThan(0);
  await Bun.sleep(30);
  expect(attempts).toBe(2);
  expect(started).toBe(1);
  expect(drip.status()).toEqual({ fake: "status" } as never);

  let neverAttempts = 0;
  const never = new OpeningDrip(
    async () => {
      neverAttempts++;
      throw new Error("rpc down");
    },
    quiet,
    30,
    5,
  );
  await Bun.sleep(12);
  never.close();
  const tried = neverAttempts;
  expect(tried).toBeGreaterThan(0);
  await Bun.sleep(30);
  expect(neverAttempts).toBe(tried);
});

test("an open that completes after close is closed at once, never started", async () => {
  let finish!: (d: Drip) => void;
  let closed = 0;
  let started = 0;
  const fake = {
    wallet: PublicKey.default,
    pool: PublicKey.default,
    start: () => void started++,
    close: () => void closed++,
  } as unknown as Drip;
  const drip = new OpeningDrip(() => new Promise<Drip>((r) => (finish = r)), quiet, 30, 5);
  drip.close();
  finish(fake);
  await Bun.sleep(1);
  expect([closed, started]).toEqual([1, 0]);
});

test("another process serving the database's drip: logged at ERROR once, never retried, refused as dripDisabled", async () => {
  let attempts = 0;
  const lines: string[] = [];
  const drip = new OpeningDrip(
    async () => {
      attempts++;
      throw new DripLocked("another process serves the drip of api.db: database is locked");
    },
    lineLogger((l) => lines.push(l)),
    30,
    5,
  );
  await Bun.sleep(30);
  expect(attempts).toBe(1);
  expect(lines.filter((l) => l.includes("ERROR"))).toHaveLength(1);
  for (const call of [() => drip.status(), () => drip.request("x", "203.0.113.7", null)]) {
    let refused: unknown;
    try {
      await call();
    } catch (e) {
      refused = e;
    }
    expect(refused).toBeInstanceOf(DripRefused);
    expect([(refused as DripRefused).status, (refused as DripRefused).code]).toEqual([503, "dripDisabled"]);
  }
  drip.close();
});
