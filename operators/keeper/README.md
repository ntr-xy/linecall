# parallax-keeper

Opens and cranks oracle rounds, and runs markets: opens and seeds one per period on eligible windows (it plans with the
oracle's own eligibility rule), takes liquidity out when trading ends, resolves, redeems and sweeps fees. Alerts go to
its status file, which the watchdog forwards.

```sh
bun src/main.ts run  --config <keeper.json> --key <keypair.json>   # tick forever
bun src/main.ts tick --config <keeper.json> --key <keypair.json>   # one tick
bun test
```
