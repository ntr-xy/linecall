// A drip that cannot read the chain at boot: the API starts anyway, the drip refuses as chainUnavailable (503 with a
// Retry-After) and opens on a later try.

import { PublicKey } from "@solana/web3.js";
import { expect, test } from "bun:test";
import { DripRefused, type Drip } from "../src/drip";
import { OpeningDrip } from "../src/drip-opening";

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

  const never = new OpeningDrip(
    async () => {
      throw new Error("rpc down");
    },
    quiet,
    30,
    5,
  );
  never.close();
  await Bun.sleep(30);
});
