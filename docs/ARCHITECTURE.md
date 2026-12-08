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

The diagrams below are in [diagrams/](diagrams): each `.svg` has a `.excalidraw` source you can open and edit at
[excalidraw.com](https://excalidraw.com).

## The whole system

![Camera, three verifiers and the keeper off-chain; the oracle, adapter and pm-AMM on Solana; the API and web app; players and anyone rerunning a count](diagrams/01-system.svg)

Every verifier reads the same minute of the same stream with the same recipe (the spec), and commits then reveals its
count to the oracle program. The keeper opens rounds and markets and cranks them forward; it decides nothing. The
oracle's final value goes to the adapter program, which is the pm-AMM market's authority and resolves it. The API
indexes both programs for the web app, and anyone can rerun a minute and compare it with the reveals.

## One round in time

![One round on a time axis: trading until T, the minute, the read, the commit and reveal phases, settlement, the rerun window, and the roll on failure](diagrams/02-round-timeline.svg)

1. **A round opens.** The keeper opens a round for each window of a feed (one minute every 15 min, in the feed's
   operating hours), as far ahead as the oracle allows (`max_open_lead_secs`: two hours on this deployment). It opens
   one market per period (`markets.windowEverySecs`: every 15-minute round on this deployment, 12 h by default) on an
   eligible window, as the oracle's own rule decides (`FeedPricing::check_eligible`: enough history in that hour of
   day, a healthy failure rate). The threshold K is the feed's average count at that hour.
2. **Players trade** YES or NO on pm-AMM until the minute starts. pm-AMM's liquidity winds down to zero at expiry, and
   expiry is the window's start, so nobody trades on what the camera already shows.
3. **Verifiers count.** Each verifier's engine reads the same minute of the stream with the feed's pinned spec, seals
   its count in a commitment, then reveals it. Phase lengths are the oracle's config; on this deployment commits open
   90 s after the window starts, the commit phase lasts 8 minutes and the reveal phase 2 minutes.
4. **The oracle settles** on the median once a quorum agrees within tolerance; agreeing verifiers are rewarded,
   disagreeing or silent ones slashed. A failed window rolls its market to the next window, and after 12 failed windows
   in a row the market resolves NO.
5. **The adapter resolves** the market from the oracle's round, and winners collect.

## Inside a verifier

![A verifier's two lanes over the same bytes: the evidence lane hashes the video payloads into an evidence root; the counting lane decodes, checks the view, detects, tracks and counts line crossings; both meet in a Reading that is committed, revealed and published](diagrams/03-verifier.svg)

The engine fetches the window's HLS segments by sequence number and works on them twice. The evidence lane demuxes each
MPEG-TS segment to its H.264 payload and hashes it; the evidence root covers every segment's sequence number, time,
length and hash, so agreeing on the root means agreeing on the footage and where it sits in time. The counting lane
decodes with the pinned ffmpeg, checks the camera's identity and aim against the spec's view fingerprint, runs the
pinned YOLOX detector, tracks vehicles and counts crossings of the spec's line. The Reading (value, status, evidence
root, spec hash) is committed as a salted hash, revealed after the commit phase, and published to the API for the
round's receipt. A missing segment or a stream outage makes the verifier abstain: it never commits a guess.

## What is pinned, and what can move

![Camera to spec to feed to round: the spec names the camera by its view and pins the recipe; the feed carries the stream id; each round snapshots both at open](diagrams/06-camera-spec.svg)

The spec is content-addressed and fixes everything about how a minute is counted. Only the stream id can change, because
live streams rotate their ids: it sits on the Feed, set by its source operator, and each Round snapshots it at open, so
a change never reaches a round in progress. A wrong stream fails the view check (`view_mismatch`), so it fails a round
rather than producing a wrong count. Every change is a public event.

## Settlement

![The oracle's four checks in order: quorum, majority ok, majority evidence root, median within tolerance; the failure each one gives; and what a final or failed round triggers](diagrams/04-settlement.svg)

The rule is `programs/oracle/src/consensus.rs`. A Final round pays the agreeing verifiers from the reward pool, which
the adapter fills with pm-AMM's creator fees from trades, adds the value to the feed's hour-of-day histogram (the next
K, opening price and eligibility come from it), and lets the adapter resolve the market. A Failed round counts against
the feed's failure rate, and its market rolls on.

## Checking it

![How anyone checks a round: read the round from the API, check the spec's hash, rerun the minute with the CLI, and compare value and evidence root with the reveals](diagrams/05-rerun.svg)

`scripts/check.sh` is the whole gate: golden vectors, Rust (fmt, clippy, SBF builds, tests), the chain client's IDLs
against the builds, TypeScript (format, types, tests) and dependency pins. To rerun a counted minute yourself, see
"Check a round yourself" in the README; to confirm the deployed programs are this code, "Verify it on devnet".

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
