# Architecture

Linecall turns a public live camera into prediction markets: "will more than K vehicles cross the line in this
minute?". Independent verifiers count the minute, an on-chain oracle takes the median, and the market settles from it.
Anyone can rerun a count from the pinned spec and get the same number.

The repository has two halves:

- **The protocol** is everything needed to check or run it: the Solana programs (`programs/`), the shared contracts
  (`crates/`, `packages/core`), the counting engine (`packages/engine`), the chain client (`packages/chain`), and the
  verifier, keeper and admin tools (`operators/`). The programs keep their source paths: a program's built bytes embed
  them, so building from this layout reproduces the deployed programs exactly.
- **`product/`** is Linecall the product: the website and play app, the API that indexes the chain for it, and the
  tooling that runs the live services.

Pinned data stays at the root: `specs/` (counting specs, named by hash; a feed's on-chain spec URI is
`specs/<hash>.json`), `vectors/` (golden vectors every implementation must pass) and `models/` (the detector model's
manifest; weights are fetched by `scripts/fetch-models.ts`).

## How a round flows

```mermaid
flowchart LR
  cam["Live camera<br/>(YouTube HLS)"]
  subgraph protocol["protocol"]
    eng["engine<br/>decode, detect, track,<br/>count line crossings"]
    ver["verifier ×3<br/>commit, then reveal"]
    ora["oracle program<br/>rounds, median, histogram"]
    ada["pmamm adapter program<br/>open, resolve markets"]
    kee["keeper<br/>opens rounds and markets,<br/>cranks, finalizes"]
  end
  amm["pm-AMM<br/>(upstream program)"]
  subgraph product
    api["api<br/>indexer, REST, WS, drip"]
    web["web<br/>landing, docs, play app"]
  end
  cam --> eng --> ver --> ora
  kee --> ora
  kee --> ada
  ora -- "final value" --> ada --> amm
  ora --> api
  amm --> api --> web
  web -- "player's trades (Privy wallet)" --> amm
```

1. **A round opens.** The keeper opens a round for each window of a feed (one minute every 15 min, in the feed's
   operating hours), as far ahead as the oracle allows (`max_open_lead_secs`: two hours on this deployment). It opens
   one market per period (`markets.windowEverySecs`: every 15-minute round on this deployment, 12 h by default) on an
   eligible window, as the oracle's own rule decides (`FeedPricing::check_eligible`: enough history in that hour of
   day, a healthy failure rate). The threshold K is the feed's average count at that hour.
2. **Players trade** YES or NO on pm-AMM until the minute starts.
3. **Verifiers count.** Each verifier's engine reads the same minute of the stream with the feed's pinned spec, seals
   its count in a commitment, then reveals it. A reading commits to the exact video segments it read (an evidence root)
   and to the spec, by hash.
4. **The oracle settles** on the median once a quorum agrees within tolerance; agreeing verifiers are rewarded,
   disagreeing or silent ones slashed. A failed window rolls its market to the next window.
5. **The adapter resolves** the market from the oracle's round, and winners collect.

## The pieces

| Path | What it is |
| --- | --- |
| `programs/oracle` | Feeds, verifiers, commit-reveal rounds, the hour-of-day histogram, rewards (Anchor) |
| `programs/pmamm` | The adapter that opens pm-AMM markets on rounds and resolves them (Anchor) |
| `programs/pmamm-tests` | LiteSVM tests of the adapter against the pinned pm-AMM binary |
| `programs/idls`, `programs/pmamm-tests/pins.json` | The upstream pm-AMM program's IDL and binary pin |
| `crates/parallax-core` | Shared contracts in Rust (`no_std`): hashing, commitments, status codes |
| `packages/core` | The same contracts in TypeScript, passing the same vectors |
| `packages/engine` | The counting engine and the `parallax` CLI: one window in, one signed Reading out |
| `packages/chain` | Typed clients for both programs, account decoding, builders, an RPC layer |
| `operators/verifier` | Runs a staked verifier: reads windows, commits, reveals |
| `operators/keeper` | Opens and cranks rounds, opens, seeds and resolves markets |
| `operators/admin` | Sets up a deployment and runs custody and feed operations (plan first, `--apply` to send) |
| `product/api` | Indexer, REST API (`/v1/openapi.json`), `WS /v1/live`, and the faucet drip for signed-in players' own wallets |
| `product/web` | The landing page and docs (linecall.trade) and the play app (app.linecall.trade) |
| `product/ops` | Runs the live services under launchd from a pinned checkout, and the watchdog |

## Checking it

`scripts/check.sh` is the whole gate: golden vectors, Rust (fmt, clippy, SBF builds, tests), the chain client's IDLs
against the builds, TypeScript (format, types, tests) and dependency pins. To rerun a counted minute yourself, see
"Check a round yourself" in the README.
