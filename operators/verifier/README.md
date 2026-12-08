# parallax-verifier

Runs one staked verifier: for each window of its feeds it runs the engine, commits a sealed count, reveals it after the
commit phase, and closes its commits. The authority key owns the stake; an operator key may sign rounds.

```sh
bun src/main.ts register --key <authority.json> --stake <tokens>
bun src/main.ts run --key <operator.json> --feed tokyo-yasukuni [--data <dir>] [--api <url>]
bun src/main.ts status --key <key.json>
```

With `--api <url>` it publishes each signed Reading to that API after its reveal (`src/publish.ts`), which round
receipts show; without it the readings stay in its local outbox.

Verifiers are allowlisted on devnet: committing needs the config authority's approval. Keys stay outside every
checkout.
