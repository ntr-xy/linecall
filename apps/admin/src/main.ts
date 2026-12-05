#!/usr/bin/env bun
// parallax-admin: sets up a fresh oracle deployment and runs its feed operations. Every command prints its plan and
// sends nothing unless given --apply; a plan with refusals is never sent.
//
//   parallax-admin setup <manifest.json>                    config, feeds, vetting, verifier approval (manifest.ts)
//   parallax-admin set-source <feed> youtube:<id>           the feed's source operator's key
//   parallax-admin set-source-operator <feed> <pubkey>      the feed's custodian's key
//   parallax-admin set-hours <feed> <mask|ranges>           the feed's custodian's key; starts a new stats epoch
//   parallax-admin sync-rounds <feed>                       any key (it pays the fees)
//
// Options: --key <keypair.json> (required: the signer; with no --apply only its public key is used), --apply.
// Program ids are @parallax/chain's. Environment: SOLANA_RPC (comma-separated endpoints, failover in order; default
// public devnet). Keep keys outside every checkout.

import { endpointsFromEnv, RpcChain } from "@parallax/chain";
import { parseSource } from "@parallax/core";
import { Keypair, PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parseHours } from "./hours";
import { loadManifest } from "./manifest";
import {
  apply,
  describePlan,
  setHoursPlan,
  setSourceOperatorPlan,
  setSourcePlan,
  setupPlan,
  syncRoundsPlan,
  type Plan,
} from "./operations";

const USAGE = `usage:
  parallax-admin setup <manifest.json> --key <keypair.json> [--apply]
  parallax-admin set-source <feed> youtube:<id> --key <keypair.json> [--apply]
  parallax-admin set-source-operator <feed> <pubkey> --key <keypair.json> [--apply]
  parallax-admin set-hours <feed> <mask|ranges> --key <keypair.json> [--apply]
  parallax-admin sync-rounds <feed> --key <keypair.json> [--apply]
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { key: { type: "string" }, apply: { type: "boolean", default: false } },
});
const [command, ...args] = positionals;
const arity: Record<string, number> = {
  setup: 1,
  "set-source": 2,
  "set-source-operator": 2,
  "set-hours": 2,
  "sync-rounds": 1,
};
if (command === undefined || arity[command] !== args.length || !values.key) {
  process.stderr.write(USAGE);
  process.exit(2);
}

const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(values.key, "utf8"))));
const chain = new RpcChain({ endpoints: endpointsFromEnv(), log: (l) => console.error(l) });
const me = signer.publicKey;
const [a, b] = args as [string, string];

let plan: Plan;
switch (command) {
  case "setup":
    plan = await setupPlan(chain, me, loadManifest(a));
    break;
  case "set-source":
    plan = await setSourcePlan(chain, me, a, parseSource(b));
    break;
  case "set-source-operator":
    plan = await setSourceOperatorPlan(chain, me, a, new PublicKey(b));
    break;
  case "set-hours":
    plan = await setHoursPlan(chain, me, a, parseHours(b));
    break;
  default:
    plan = await syncRoundsPlan(chain, a);
}

console.log(`signer ${me.toBase58()}`);
console.log(describePlan(plan));
if (plan.refusals.length > 0) process.exit(1);
if (!values.apply) {
  if (plan.steps.length > 0) console.log("dry run: nothing sent (--apply sends these steps)");
  process.exit(0);
}
await apply(chain, plan, signer, (line) => console.log(line));
