#!/usr/bin/env bun
// parallax-api: the indexer and the REST API (OpenAPI at /v1/openapi.json) in one process with one SQLite writer.
// Every chain read is at finalized. Configuration from the environment only (config.ts). SIGINT/SIGTERM stop it.

import { DEVNET_GENESIS_HASH, RpcChain } from "@parallax/chain";
import { createApp } from "./app";
import { configFromEnv } from "./config";
import { openDatabase } from "./db";
import { RpcHistory } from "./history";
import { Indexer } from "./indexer";
import { lineLogger } from "./log";
import { Views } from "./views";

const log = lineLogger();
const config = configFromEnv();
const chain = new RpcChain({ endpoints: config.rpc, commitment: "finalized", log: (l) => log.warn(l) });
await chain.checkCluster(DEVNET_GENESIS_HASH);
const db = openDatabase(config.dbPath);
const indexer = new Indexer({ db, chain, history: new RpcHistory(chain), log });
const app = createApp({
  views: new Views(db, () => indexer.chainNow()),
  indexer,
  log,
  corsOrigins: config.corsOrigins,
  pollSecs: config.pollSecs,
});

const server = Bun.serve({ port: config.port, fetch: (req) => app.fetch(req) });
indexer.start(config.pollSecs);
log.info(`api on :${server.port}, rpc ${config.rpc.map((u) => new URL(u).host).join(", ")}`);

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    log.info(`${signal}: stopping`);
    indexer.stop();
    void server.stop().then(() => {
      db.close();
      process.exit(0);
    });
  });
