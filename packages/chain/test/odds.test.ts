// The oracle's market odds (oracle::odds::FeedPricing) mirrored in odds.ts, against what the oracle's Rust says of
// synthetic feeds (test/odds-vectors.json, written by packages/chain/vectors): the pooled dispersion ratio, then for
// every hour of the day and thresholds across the whole normal-tail table, the history probability, the opening price
// and the eligibility refusal.

import { describe, expect, test } from "bun:test";
import { decodeOracle, FeedPricing, ORACLE_PROGRAM_ID, type Feed } from "../src";
import vectors from "./odds-vectors.json";

const camel = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

describe("odds", () => {
  test("the vectors reach every refusal and the whole tail table", () => {
    const refusals = new Set(
      vectors.feeds.flatMap((f) => f.windows.flatMap((w) => w.thresholds.map((t) => t.refusal))),
    );
    expect(refusals.size).toBe(7);
    const probabilities = new Set(
      vectors.feeds.flatMap((f) => f.windows.flatMap((w) => w.thresholds.map((t) => t.probabilityBps))),
    );
    expect(probabilities.size).toBeGreaterThan(300);
  });

  for (const f of vectors.feeds)
    test(f.name, () => {
      const feed = decodeOracle("feed", { data: Buffer.from(f.hex, "hex"), owner: ORACLE_PROGRAM_ID }) as Feed;
      const pricing = new FeedPricing(feed);
      expect(pricing.pooled?.toString() ?? null).toBe(f.pooledScaled);
      for (const w of f.windows)
        for (const t of w.thresholds) {
          const k = BigInt(t.threshold);
          const at = `${f.name} ${w.windowStart} > ${t.threshold}`;
          expect([at, pricing.historyProbabilityBps(BigInt(w.windowStart), k)]).toEqual([at, t.probabilityBps]);
          expect([at, pricing.openingPriceBps(BigInt(w.windowStart), k)]).toEqual([at, t.openingPriceBps]);
          expect([at, pricing.refusal(BigInt(w.windowStart), k)]).toEqual([at, t.refusal && camel(t.refusal)]);
        }
    });
});
