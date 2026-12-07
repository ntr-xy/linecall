// The configuration refuses a low-SOL alert at or below the reserve: at the reserve the keeper has already stopped
// opening markets, so such an alert would only ever report what had already happened.

import { expect, test } from "bun:test";
import { KeeperConfigSchema } from "../src/config";

const base = { feeds: ["tokyo"], statusPath: "s.json", pauseListPath: "p.json" };

test("the defaults alert above the reserve", () => {
  const c = KeeperConfigSchema.parse(base);
  expect(c.alerts.lowSol > c.reserveSol).toBe(true);
});

test("a low-SOL alert at or below the reserve is refused", () => {
  for (const lowSol of [0.3, 0.4])
    expect(() => KeeperConfigSchema.parse({ ...base, reserveSol: 0.4, alerts: { lowSol } })).toThrow(
      "alerts.lowSol must exceed reserveSol",
    );
  expect(KeeperConfigSchema.parse({ ...base, reserveSol: 0.4, alerts: { lowSol: 1.5 } }).alerts.lowSol).toBe(
    1_500_000_000n,
  );
});
