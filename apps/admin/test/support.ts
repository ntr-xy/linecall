// The test deployment's manifest (TEST_PARAMS and two feeds, as the operator writes them) and helpers shared by the
// admin tests.

import { fetchOracleAccount, oraclePda } from "@parallax/chain";
import type { OracleEnv } from "@parallax/chain/testing";
import { Keypair } from "@solana/web3.js";
import { join } from "node:path";
import { manifestFrom, type Manifest } from "../src/manifest";
import type { Plan } from "../src/operations";

export const FIXTURES = join(import.meta.dir, "fixtures");
export const TOKYO_SPEC = "d69b31465d76d6add3681e08de573545d72a1c725cc40a0b278ab421e733f8aa";
export const OTHER_SPEC = "59087726df9770ef2ddc324782b28edc11d90da0502eee3d7a0df561800956d9";
export const HOUR = 3600;
export const CADENCE = 900;

export const watcher = Keypair.generate();
export const jacksonWatcher = Keypair.generate();

/** TEST_PARAMS as the manifest writes them. */
export const CONFIG = {
  minStakeUsdc: "50",
  feedBondUsdc: "10",
  slashAmountUsdc: "5",
  quorum: 2,
  tolerance: { abs: 2, bps: 300 },
  phases: { observeSecs: 90, commitSecs: 480, revealSecs: 120 },
  roundRetentionSecs: 12 * HOUR,
  maxOpenLeadSecs: 2 * HOUR,
  allocationBps: 1000,
};

export const manifestValue = (patch: { tokyo?: object; config?: object; verifiers?: string[] } = {}) => ({
  config: { ...CONFIG, ...patch.config },
  feeds: [
    {
      name: "tokyo-yasukuni",
      tag: "yasukuni",
      spec: `${TOKYO_SPEC}.json`,
      source: "youtube:ErHJBXTmm2Q",
      sourceOperator: watcher.publicKey.toBase58(),
      hours: "all",
      cadenceSecs: CADENCE,
      offsetSecs: 0,
      quorum: 3,
      tolerance: { abs: 1, bps: 200 },
      rewarded: true,
      ...patch.tokyo,
    },
    {
      name: "jackson",
      tag: "jackson",
      spec: `${OTHER_SPEC}.json`,
      source: "youtube:3MUS7A8OTXo",
      sourceOperator: jacksonWatcher.publicKey.toBase58(),
      hours: "13-1",
      cadenceSecs: CADENCE,
      offsetSecs: 300,
      quorum: 2,
      tolerance: { abs: 2, bps: 300 },
      rewarded: false,
    },
  ],
  verifiers: patch.verifiers ?? [],
});
export const manifest = (patch: Parameters<typeof manifestValue>[0] = {}): Manifest =>
  manifestFrom(manifestValue(patch), FIXTURES);

export const whats = (plan: Plan) => plan.steps.map((s) => s.what.split(" ")[0]);
export const feedOf = (env: OracleEnv, name: string) => fetchOracleAccount(env.chain, "feed", oraclePda.feed(name));
