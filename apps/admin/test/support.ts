// The test deployment's manifest (TEST_PARAMS and two feeds, as the operator writes them) and helpers shared by the
// admin tests.

import { fetchOracleAccount, oraclePda } from "@parallax/chain";
import type { OracleEnv } from "@parallax/chain/testing";
import { Keypair } from "@solana/web3.js";
import { join } from "node:path";
import { manifestFrom, type Manifest } from "../src/manifest";
import type { Plan } from "../src/operations";

export const FIXTURES = join(import.meta.dir, "fixtures");
export const TOKYO_SPEC = "637fbaa3678df35eb8d5c09a4a9ae7b585a3e5f93633be49121038e165d64795";
export const OTHER_SPEC = "0031eec838cbb4f24698b28d940e218e56e7c0d64447da9cfb8f584acd926a17";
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
