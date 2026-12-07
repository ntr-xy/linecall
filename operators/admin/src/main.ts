#!/usr/bin/env bun
// parallax-admin: sets up a fresh oracle deployment and runs its custody and feed operations. Every command prints the
// RPC hosts and the genesis hash it is bound to, then its plan, and sends nothing unless given --apply; a plan with
// refusals is never sent. operators/admin/RUNBOOK.md walks through a deployment.
//
//   parallax-admin setup <manifest.json>                    config, feeds, vetting, verifier approval (manifest.ts)
//   parallax-admin update-config <params.json>              config authority; the manifest's `config` block alone
//   parallax-admin approve-verifier <verifier>              config authority; the Verifier account, once registered
//   parallax-admin revoke-verifier <verifier>               config authority
//   parallax-admin set-rewarded <feed> true|false           config authority; false hands custody back to the creator
//   parallax-admin update-feed-spec <feed> <spec.json>      the feed's custodian; a new stats epoch (--spec-uri <uri>)
//   parallax-admin set-feed-spec-uri <feed> <uri>           the feed's creator
//   parallax-admin retire-feed <feed>                       the feed's custodian; cannot be undone
//   parallax-admin set-source <feed> youtube:<id>           the feed's source operator
//   parallax-admin set-source-operator <feed> <pubkey>      the feed's custodian
//   parallax-admin set-hours <feed> <mask|ranges>           the feed's custodian; starts a new stats epoch
//   parallax-admin sync-rounds <feed>                       any key (it pays the fees)
//
// Options: --key <keypair.json> (required: the signer; with no --apply only its public key is used), --apply,
// --genesis <hash> (the cluster every endpoint must serve; default the manifest's genesisHash for setup, else
// devnet's). Program ids are @parallax/chain's. Environment: SOLANA_RPC (comma-separated endpoints, failover in
// order; default public devnet). Keep keys outside every checkout.

import { endpointsFromEnv, RpcChain } from "@parallax/chain";
import { parseSource } from "@parallax/core";
import { Keypair, PublicKey } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { bindCluster, expectedGenesis } from "./cluster";
import { parseHours } from "./hours";
import { loadManifest, loadParams, specFrom, type Manifest } from "./manifest";
import {
  apply,
  approveVerifierPlan,
  describePlan,
  retireFeedPlan,
  revokeVerifierPlan,
  setFeedSpecUriPlan,
  setHoursPlan,
  setRewardedPlan,
  setSourceOperatorPlan,
  setSourcePlan,
  setupPlan,
  syncRoundsPlan,
  updateConfigPlan,
  updateFeedSpecPlan,
  type Plan,
} from "./operations";

/** Each command's positional arguments, as the usage writes them. */
const COMMANDS: Record<string, string[]> = {
  setup: ["<manifest.json>"],
  "update-config": ["<params.json>"],
  "approve-verifier": ["<verifier>"],
  "revoke-verifier": ["<verifier>"],
  "set-rewarded": ["<feed>", "true|false"],
  "update-feed-spec": ["<feed>", "<spec.json>"],
  "set-feed-spec-uri": ["<feed>", "<uri>"],
  "retire-feed": ["<feed>"],
  "set-source": ["<feed>", "youtube:<id>"],
  "set-source-operator": ["<feed>", "<pubkey>"],
  "set-hours": ["<feed>", "<mask|ranges>"],
  "sync-rounds": ["<feed>"],
};
const USAGE = `usage:\n${Object.entries(COMMANDS)
  .map(([c, a]) => `  parallax-admin ${c} ${a.join(" ")}${c === "update-feed-spec" ? " [--spec-uri <uri>]" : ""}`)
  .join("\n")}\noptions: --key <keypair.json> (required) [--genesis <hash>] [--apply]\n`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    key: { type: "string" },
    apply: { type: "boolean", default: false },
    genesis: { type: "string" },
    "spec-uri": { type: "string" },
  },
});
const [command, ...args] = positionals;
if (command === undefined || COMMANDS[command]?.length !== args.length || !values.key) {
  process.stderr.write(USAGE);
  process.exit(2);
}
if (values["spec-uri"] !== undefined && command !== "update-feed-spec") {
  process.stderr.write("--spec-uri is for update-feed-spec only\n");
  process.exit(2);
}
const [a, b] = args as [string, string];
const flag = (text: string): boolean => {
  if (text !== "true" && text !== "false") throw new Error(`expected true or false, not ${text}`);
  return text === "true";
};

// Everything the command takes is read and checked before the chain is.
const manifest: Manifest | null = command === "setup" ? loadManifest(a) : null;
const genesis = expectedGenesis(values.genesis, manifest?.genesisHash);
const signer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(values.key, "utf8"))));
const me = signer.publicKey;
const endpoints = endpointsFromEnv();
const chain = new RpcChain({ endpoints, log: (l) => console.error(l) });
await bindCluster(chain, endpoints, genesis, (line) => console.log(line));
console.log(`signer ${me.toBase58()}`);

let plan: Plan;
switch (command) {
  case "setup":
    plan = await setupPlan(chain, me, manifest!);
    break;
  case "update-config":
    plan = await updateConfigPlan(chain, me, loadParams(a));
    break;
  case "approve-verifier":
    plan = await approveVerifierPlan(chain, me, new PublicKey(a));
    break;
  case "revoke-verifier":
    plan = await revokeVerifierPlan(chain, me, new PublicKey(a));
    break;
  case "set-rewarded":
    plan = await setRewardedPlan(chain, me, a, flag(b));
    break;
  case "update-feed-spec":
    plan = await updateFeedSpecPlan(chain, me, a, specFrom(b), values["spec-uri"]);
    break;
  case "set-feed-spec-uri":
    plan = await setFeedSpecUriPlan(chain, me, a, b);
    break;
  case "retire-feed":
    plan = await retireFeedPlan(chain, me, a);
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

console.log(describePlan(plan));
if (plan.refusals.length > 0) process.exit(1);
if (!values.apply) {
  if (plan.steps.length > 0) console.log("dry run: nothing sent (--apply sends these steps)");
  process.exit(0);
}
await apply(chain, plan, signer, (line) => console.log(line));
