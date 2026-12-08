# Packages

The protocol's TypeScript libraries, used by the operators and the product. See
[docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

| | |
| --- | --- |
| [core](core) | `@parallax/core`: the TypeScript mirror of [crates/parallax-core](../crates/parallax-core) (schemas, JCS, hashes, MPEG-TS payload, commitments); its index is browser-safe |
| [engine](engine) | `@parallax/engine`: the counting engine and the `parallax` CLI (`bun run parallax read ...`) |
| [chain](chain) | `@parallax/chain`: typed clients for both programs, decoding, builders, the odds and schedule mirrors, RPC failover |

```sh
bun test                       # inside a package
bun run --filter '*' test      # every workspace, from the repo root
```
