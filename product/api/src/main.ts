#!/usr/bin/env bun
// parallax-api: the indexer, the REST API (OpenAPI at /v1/openapi.json), WS /v1/live and the drip in one process with
// one SQLite writer. Every index read is at finalized. Configuration from the environment only (config.ts).
// SIGINT/SIGTERM stop it.

import { DEVNET_GENESIS_HASH, RpcChain } from "@parallax/chain";
import { createApp } from "./app";
import { budgetedChain, budgetedHistory, RpcBudget } from "./budget";
import { configFromEnv } from "./config";
import { openDatabase } from "./db";
import { Drip, loadKeypair } from "./drip";
import { OpeningDrip } from "./drip-opening";
import { DripRefill } from "./drip-refill";
import { Indexer } from "./indexer";
import { Names } from "./names";
import { LIVE_DEFAULTS, Live } from "./live";
import { lineLogger } from "./log";
import { PrivyIdentity } from "./privy";
import { Readings } from "./readings";
import { serve } from "./server";
import { SpecStore } from "./specs";
import { Views } from "./views";

const log = lineLogger();
const config = configFromEnv();
const chain = new RpcChain({ endpoints: config.rpc, commitment: "finalized", log: (l) => log.warn(l) });
await chain.checkCluster(DEVNET_GENESIS_HASH);
const db = openDatabase(config.dbPath);
// The RPC key is shared with the verifiers and the keeper: the indexer spends at most its budget (DESIGN.md §2a).
const budget = new RpcBudget(config.rpcBudget);
const indexer = new Indexer({
  db,
  chain: budgetedChain(chain, budget),
  history: budgetedHistory(chain, budget),
  log,
  reconcileSecs: config.reconcileSecs,
  programsSecs: config.programsSecs,
  lpPollSecs: config.lpPollSecs,
  settledPollSecs: config.settledPollSecs,
  perAddressPerPass: config.historyPerAddress,
});
const views = new Views(db, () => indexer.chainNow(), { houseWallets: config.houseWallets });
const specs = new SpecStore(config.specsDir);
// The drip sends and confirms at confirmed (fate settles at finalized height); it is off without a keypair. It opens
// once the chain answers (it reads a token account's rent), so a down RPC at boot leaves only the drip waiting.
// It funds only the Privy app's signed-in players, checking their identity tokens against the app's published keys.
const { keypairPath, privyAppId, ...dripLimits } = config.drip;
const dripServing =
  keypairPath === null ? null : { keypair: loadKeypair(keypairPath), identity: new PrivyIdentity(privyAppId) };
const drip =
  dripServing === null
    ? null
    : new OpeningDrip(
        () =>
          Drip.open({
            db,
            chain: new RpcChain({ endpoints: config.rpc, commitment: "confirmed", log: (l) => log.warn(l) }),
            log,
            ...dripServing,
            ...dripLimits,
          }),
        log,
        30,
      );
const app = createApp({
  views,
  readings: new Readings({ db, views, specs, pollSecs: config.pollSecs }),
  names: new Names({ db, perClientPerMinute: config.namesPerMinute }),
  specs,
  indexer,
  log,
  corsOrigins: config.corsOrigins,
  pollSecs: config.pollSecs,
  reconcileSecs: config.reconcileSecs,
  programsSecs: config.programsSecs,
  readingsPerMinute: config.readingsPerMinute,
  trustedProxies: config.trustedProxies,
  drip,
});

const liveOptions = { ...LIVE_DEFAULTS, origins: config.corsOrigins };
const live = new Live(liveOptions, log);
indexer.onChange((changes) => live.publish(changes));

const server = serve({ port: config.port, app, live, liveOptions, trustedProxies: config.trustedProxies });
live.start();
indexer.start(config.pollSecs);
log.info(`api on :${server.port}, rpc ${config.rpc.map((u) => new URL(u).host).join(", ")}`);
if (!drip) log.info("drip off (no PARALLAX_DRIP_KEYPAIR)");
const refill = drip && config.refill ? new DripRefill(drip, log, config.refill) : null;
refill?.start(60);

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    log.info(`${signal}: stopping`);
    indexer.stop();
    refill?.stop();
    drip?.close();
    live.stop();
    void server.stop().then(() => {
      db.close();
      process.exit(0);
    });
  });
