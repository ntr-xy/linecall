# parallax-admin

Sets up a fresh oracle deployment and runs its custody and feed operations: config, feeds, vetting, verifier approval,
specs, operating hours, sources. Every command prints the cluster it is bound to and its plan, and sends nothing
without `--apply`. [RUNBOOK.md](RUNBOOK.md) walks through a deployment.

```sh
bun src/main.ts setup <manifest.json> --key <keypair.json>            # plan
bun src/main.ts setup <manifest.json> --key <keypair.json> --apply    # send
```
