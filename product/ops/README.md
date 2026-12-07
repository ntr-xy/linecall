# parallax-ops

Runs the live services (keeper, verifiers, API, tunnel, watchdog) under launchd from a checkout pinned to one commit,
so editing the development checkout never changes what is running. A deploy is one command, easy to repeat or roll
back. The services file is machine-local (format: [services.example.json](services.example.json)).

```sh
# from the repo root
bun product/ops/src/main.ts deploy --sha <commit> --only api,keeper   # check out, install, (re)start
bun product/ops/src/main.ts status
bun product/ops/src/main.ts stop --only keeper
```

The watchdog (`src/watch-main.ts`, config [watch.example.json](watch.example.json)) pushes conditions to ntfy.
