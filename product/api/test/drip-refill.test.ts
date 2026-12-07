// The drip's pool refill: it asks the faucet only when the pool is low, at most once per interval, for the drip
// wallet, and a faucet failure is logged, never thrown.

import { expect, test } from "bun:test";
import type { DripService } from "../src/drip-opening";
import { DripRefill } from "../src/drip-refill";

const quiet = { info() {}, warn() {}, error() {} };
const service = (pool: number | null) =>
  ({
    status: () => ({
      wallet: "DRIP",
      balances: pool === null ? null : { at: 0, lamports: 1, collateral: "0", dripsLeft: { sol: 100, pool } },
    }),
    request: async () => {
      throw new Error("unused");
    },
  }) as unknown as DripService;

test("asks the faucet for the drip wallet when the pool is low, at most once an hour", async () => {
  const asked: unknown[] = [];
  const clock = { now: 1_000 };
  const pool = { left: 5 as number | null };
  const refill = new DripRefill({ status: () => service(pool.left).status(), request: service(0).request }, quiet, {
    faucetUrl: "https://faucet.test/api",
    belowDrips: 20,
    clock: () => clock.now,
    fetch: (async (url: string, init: RequestInit) => {
      asked.push([url, JSON.parse(String(init.body))]);
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  });
  expect(await refill.check()).toBe(true);
  expect(asked).toEqual([["https://faucet.test/api", { wallet: "DRIP", role: "player" }]]);
  clock.now += 3_599;
  expect(await refill.check()).toBe(false);
  clock.now += 1;
  expect(await refill.check()).toBe(true);
  pool.left = 20;
  clock.now += 3_600;
  expect(await refill.check()).toBe(false); // not low
  pool.left = null;
  expect(await refill.check()).toBe(false); // nothing read yet
  expect(asked).toHaveLength(2);
});

test("a drip not open yet, or a faucet that fails, is not an error", async () => {
  const notOpen = {
    status: () => {
      throw new Error("starting");
    },
  } as unknown as DripService;
  expect(await new DripRefill(notOpen, quiet, { faucetUrl: "x", belowDrips: 20 }).check()).toBe(false);
  const failing = new DripRefill(service(1), quiet, {
    faucetUrl: "https://faucet.test/api",
    belowDrips: 20,
    fetch: (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch,
  });
  expect(await failing.check()).toBe(true);
});
