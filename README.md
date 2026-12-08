<h1 align="center">
  <img src="product/web/public/brand/og.png" alt="Linecall: prediction markets on live street cameras. Over the line or under. Make the call." width="600">
</h1>

<p align="center">
  <a href="https://app.linecall.trade"><b>Play</b></a> ·
  <a href="https://linecall.trade">Site and docs</a> ·
  <a href="https://api.linecall.trade/v1/openapi.json">API</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

### Will more than 15 vehicles cross this line in the next minute?

Linecall turns a public live street camera into a prediction market on Solana.

- **Trade:** buy YES or NO on [pm-AMM](https://predict-pm-amm.dev) until the minute starts.
- **Count:** three staked verifiers count that minute with the same pinned computer-vision model, then commit and
  reveal their counts on-chain.
- **Settle:** our oracle program takes the median and the market settles from it. Nobody signs the result by hand.
- **Check:** anyone can rerun the minute with one command and get the same number.

To play, open [app.linecall.trade](https://app.linecall.trade), sign in with an email and you get free play USDC on
devnet. The code's name is `parallax`: the repo, packages, programs and CLI.

<p align="center">
  <img src="docs/app-trade.jpg" alt="The Linecall app: the round board, the live Kabukicho camera with its counting line, the question, and the YES and NO deck" width="820">
  <br>
  <sub>A live round: the Kabukicho camera with its counting line, the question, and the YES / NO deck.</sub>
</p>

## Why

Camera betting already exists: sites like Rush Hour and BetCam take bets on traffic cameras. The operator picks the
camera, runs the AI counter and announces the result, and nobody can check it. On-chain markets are open to anyone,
but they settle on prices or on someone's word. Nothing on Solana could answer "what did the camera see?"

A public live stream is one of the few real-world sources every verifier can read byte for byte. Pin the recipe for
reading it (which seconds, which model, which line) and the count becomes something anyone can reproduce.

## How a round works

1. **Open.** The keeper opens a round for each window of the feed (one minute every 15 minutes, in its operating
   hours) and a pm-AMM market on it. The line K is the feed's average count for that hour of day, and the opening
   price comes from the oracle's on-chain hour-of-day history.
2. **Trade.** Players buy YES or NO. pm-AMM's liquidity winds down to zero at expiry, and expiry is the moment the
   minute starts, so nobody trades on what the camera is already showing.
3. **Count.** Each verifier reads the same minute of the stream with the feed's pinned spec (decoder, detector weights,
   counting line, the camera's view fingerprint) and counts vehicles crossing the line. A vehicle is a car, bus or truck
   (the detector classes the spec pins; motorbikes and bicycles don't count), counted once when it crosses, in either
   direction.
4. **Commit, then reveal.** Each verifier posts a salted hash of its count, then reveals it. A reading also commits to
   an evidence root: a hash of the exact video bytes it read, with their timestamps.
5. **Settle.** The oracle checks a quorum (2 of 3), that a majority read the same bytes, and that their counts agree
   within tolerance (±2 or 3%), then finalizes the median. The adapter program, the market's authority, resolves the
   pm-AMM market from it, and winners collect. Agreeing verifiers are paid from a reward pool that trading fees fill;
   disagreeing or silent ones are slashed. A failed window rolls the market to the next one.

![Camera, three verifiers and the keeper off-chain; the oracle, adapter and pm-AMM on Solana; the API and web app](docs/diagrams/01-system.svg)

Each step in detail, with diagrams of a round's timeline, a verifier's pipeline and the settlement rule:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Live on devnet

| | |
|---|---|
| Oracle program | `2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ` |
| pm-AMM adapter program | `83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2` |
| Feed | `tokyo-yasukuni` (`Mm8Wv5ngEUeQg1U2wyW6V348TCnKBGkZAH5HbFSwPbP`): vehicles crossing a line in Kabukicho, Tokyo, in 60 s windows every 15 min, 08:00–21:00 UTC (the camera's night hours) |
| Collateral | mock USDC `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` (play money: players get a stake from the API's drip, whose pool ops fills from the pm-AMM devnet faucet) |

A market opens on every round (the keeper's market period on this deployment) once the feed has history for that hour
of day: "Will verifiers observe more than K vehicles between hh:mm and hh:mm (or the next scheduled window if this one
fails)?" Live counts, markets and verifier records: [api.linecall.trade/v1/stats](https://api.linecall.trade/v1/stats)
and the app's Proof page.

## Check a round yourself

From a checkout of this repository, after the setup in [Develop](#develop):

```sh
curl -s https://api.linecall.trade/v1/rounds/<round address>   # its window, spec hash, source, commits and reveals
bun run parallax read --spec specs/<spec hash>.json --start <window start, ISO> --source <the round's source>
```

The reading's `value` and `evidenceRoot` should match the reveals. Run it while the round is in its commit phase: the
engine reads a window from YouTube only until about 10 minutes after the window ends. Later, YouTube's playlist can no
longer place that minute exactly, and the engine refuses to read it rather than guess.

## What a count proves, and what you trust

Read this before relying on a result. Each point is a deliberate trade-off of this devnet deployment, not an
oversight.

- **A count is checkable, not just claimed.** Every reveal commits to an evidence root over the exact video segments
  it read (MPEG-TS payload hashes with their timestamps) and to the spec (detector, line, window) by hash. Anyone can
  rerun the same window with the same spec and compare (see "Check a round yourself").
- **Accuracy is not yet published.** The engine's accuracy comes only from a blind count of held-out windows,
  declared and sealed before scoring, scored once. Until that score is published here, treat counts as unvalidated.
- **One operator runs all three verifiers today.** The quorum (2 of 3, within a tolerance) is real on-chain, but the
  three verifier keys run on one machine. They are independent programs, not independent parties.
- **Verifier admission is allowlisted.** Anyone may register and stake, but only verifiers the config authority
  approves can commit. Stake tokens are free on devnet, so open admission would let one actor register enough
  verifiers to decide or fail any round. Permissionless admission backed by real-value stake comes after devnet.
- **The view check proves which camera, not when.** Before a feed ships, a calibration protocol checks each reading's
  frames against the camera's identity and aim. A delayed restream of the same camera would still pass.
- **The source operator can fail rounds.** A feed's stream id (its source) is set by a source operator that the
  feed's custodian appoints (the config authority, once a feed is rewarded). Pointing at a wrong stream fails every
  not-yet-started round, and with a delayed restream it could supply counts from another time. Rounds that have
  started keep their source, and every change is a public event (FeedSourceUpdated, FeedSourceOperatorSet,
  RoundSourceSynced). The operator key is a hot key. Re-vetting a feed re-arms the authority's last appointee, so
  re-appoint in the same transaction if that key is in doubt.
- **A failed round never refunds.** If a window fails (stream glitch, obstructed lens, no quorum), its market rolls to
  the feed's next operating window. After 12 failed windows in a row (a 3-hour outage) it resolves NO: the literal
  answer to "will verifiers observe more than K". Markets open only on feeds with at most 10% failed rounds.
- **The custodian chooses operating hours,** and so which hour a rolling market lands in. Changing hours (or the spec)
  starts a new statistics epoch, so history cannot be trimmed to good hours.
- **One camera shipped.** Jackson Town Square failed the calibration's identity check and is not live. Tokyo is live
  only in its night hours, where its view check passes.
- **Verifiers run on a residential connection.** YouTube refuses datacenter IPs, so verifiers cannot run on cloud
  hosts; this deployment's verifiers, keeper and API run on one machine.
- **The programs are upgradeable** by a single devnet key, which is also the config authority. It moves to a Squads
  multisig before mainnet. Check it yourself: "Verify it on devnet" below, or the Proof page (`/proof#trust`).

## Verify it on devnet

What is deployed, who can change it, and whether it is this repository's code, read-only with the Solana CLI and
anchor-cli 1.2.2 (`scripts/install-toolchain.sh` installs both):

```sh
solana program show 2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ -u devnet   # oracle
solana program show 83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2 -u devnet   # pm-AMM adapter
```

Both name `9NRZnmKzqRgwMdMFL3Gd3oKhgWSzdeH7Jna1ZXDAoo4U` as `Authority`: the one key that can upgrade them (and the
oracle's config authority). `Last Deployed In Slot` changes with every upgrade.

Each program's IDL, published to the Program Metadata Program (what Solana Explorer decodes their transactions with),
is byte for byte the committed one:

```sh
anchor idl fetch 2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ --provider.cluster devnet -o oracle.json
anchor idl fetch 83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2 --provider.cluster devnet -o pmamm.json
cmp oracle.json packages/chain/idl/oracle.json && cmp pmamm.json packages/chain/idl/pmamm.json
```

anchor-cli 1.2.2 fetches with the Program Metadata Program's client, @solana-program/program-metadata 0.5.1, which
does the same without Anchor (this is the form checked against the committed IDLs):
`npx --yes --package=@solana-program/program-metadata@0.5.1 -- program-metadata --rpc https://api.devnet.solana.com
fetch idl <program id> -o <file>`.

The deployed binaries:

```sh
solana program dump 2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ oracle.so -u devnet && shasum -a 256 oracle.so
# 6675367701c75cdf3a5aa588253f62929fece0f102ab578885fb8dbdccb16692
solana program dump 83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2 pmamm.so -u devnet && shasum -a 256 pmamm.so
# 349ce0bbc06603c10fdfeb0d81d524ea0a2c2dffb659335dfdfb3012516b8357
```

These are the bytes `scripts/build-sbf.sh oracle` and `scripts/build-sbf.sh pmamm` built from `programs/` for the
deployment (`target/deploy/*.so`). Whether a build on another machine reproduces them byte for byte has not been
checked.

Every 5 minutes the API reads each program's account, its ProgramData header (upgrade authority and deploy slot) and
its published IDL, which it compares with the IDL it was built with, and serves the result in `GET /v1/stats`
(`programs`, with when it was read and whether the last read failed); the Proof page shows it. It never reads the
binaries: their sha256 is for you to check as above.

## Built during the hackathon

All of it, starting 3 Dec 2026 (the commit history shows when): both Anchor programs (the oracle and the pm-AMM
adapter), the `no_std` Rust core and its TypeScript mirror with golden vectors from an independent Python reference, the
counting engine, the verifier, keeper and admin tools, the API and the app.

Open-source components we use and did not write: the upstream pm-AMM program (MIT, called unmodified;
[programs/idls](programs/idls)), the YOLOX-m detector weights (Apache-2.0; [models/manifest.json](models/manifest.json)),
ONNX Runtime and ffmpeg.

## What's next

- **Outside verifiers** with real stake, so the count no longer depends on us.
- **More cameras**, with their owners earning a share of the fees.
- **More things to count**: boats, crowds, parking.

## Layout

How the pieces fit, with a diagram of a round from camera to payout: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Every program, package, operator tool and product app has its own README, and each top-level folder
([programs](programs), [packages](packages), [operators](operators), [product](product), [scripts](scripts),
[vectors](vectors)) has an index.

**The protocol** (the programs' source paths are kept stable: a program's built bytes embed them, so these build to the
deployed hashes):

| Path | What |
|---|---|
| `programs/` | Anchor programs (SBPFv3): `oracle` (feeds, verifiers, rounds, histogram, rewards) and `pmamm` (the pm-AMM adapter) |
| `crates/parallax-core` | Rust, `no_std`: Q48 LMSR, commitment and evidence layouts, spec hash, reading status |
| `packages/core` | TypeScript mirror (`@parallax/core`): spec and reading schemas, JCS, hashes, MPEG-TS video payload |
| `packages/engine` | the reading engine and `parallax` CLI: segment sources, ffmpeg decode, YOLOX on ONNX Runtime, line crossing |
| `packages/chain` | typed clients for both programs, account decoding, builders, the odds and schedule mirrors, RPC failover |
| `operators/verifier` | a staked verifier: reads windows, commits, reveals |
| `operators/keeper` | opens and cranks rounds; opens, seeds and resolves markets |
| `operators/admin` | deployment setup and custody operations (plan first, `--apply` to send); `RUNBOOK.md` |
| `programs/pmamm-tests` | the adapter in LiteSVM against the pinned pm-AMM binary |
| `programs/idls`, `programs/pmamm-tests/pins.json` | the upstream pm-AMM program's vendored IDL, and the sha256 of the devnet binaries LiteSVM loads |

**Pinned data:**

| Path | What |
|---|---|
| `specs/` | content-addressed specs: `specs/<hash>.json` (a feed's on-chain spec URI), blobs in `specs/blobs/<sha256>` |
| `vectors/` | golden vectors both implementations must pass, written by an independent reference |
| `models/` | detector manifest (`manifest.json`); model files are fetched, not committed |

**The product** (Linecall):

| Path | What |
|---|---|
| `product/web` | linecall.trade (landing, /docs/) and app.linecall.trade (play) |
| `product/api` | indexer, REST (`/v1/openapi.json`), `WS /v1/live`, the faucet drip; api.linecall.trade |
| `product/ops` | runs the live services under launchd from a pinned checkout, and the watchdog |

`scripts/` holds the toolchain install, the SBF build, the IDL sync, model and program fetches, and the full gate
(`check.sh`): [scripts/README.md](scripts/README.md).

## Develop

Needs macOS on Apple silicon or Linux on x86_64 (the platforms `scripts/toolchain.env` pins), [Bun](https://bun.sh)
1.4.4, Rust via rustup (the version in `rust-toolchain.toml` installs itself), ffmpeg 9.0, and Python 3 for the vector
check. Everything else is pinned in `scripts/toolchain.env` and installed into `.tools/`.

```sh
scripts/install-toolchain.sh   # Agave 4.4.2, anchor-cli 1.2.2, yt-dlp, deno into .tools/; checks bun, ffmpeg, rustc
bun install
cp .env.example .env           # RPC endpoints, for anything that talks to devnet
bun run fetch-models           # models in models/manifest.json, sha256-verified; exported ones need uv, git, network
bun run fetch-programs         # programs/pmamm-tests/pins.json's binaries, from the local sha256 cache; devnet on first use
scripts/check.sh               # the full gate: vectors, fmt, clippy, SBF builds, IDL copies, Rust and TS tests, types, pins
```

Day to day:

| Task | Command |
|---|---|
| Test one package or app | `bun test` in its folder (the web app: `bun run test`) |
| Test and typecheck every workspace | `bun run --filter '*' test`, `bun run --filter '*' typecheck` |
| Test the Rust | `cargo test --workspace` (or `-p oracle`, `-p pmamm`, `-p pmamm-tests`, `-p parallax-core`) |
| Build a program | `scripts/build-sbf.sh oracle` (pinned `cargo-build-sbf --arch v3`, then `anchor idl build`; never `anchor build`) |
| Refresh the chain client after an interface change | `scripts/sync-chain-idl.sh` |
| Run the sites locally | `bun run dev` in `product/web` (`VITE_DATA=mock` runs an in-browser simulation) |
| Format | `bun run format` (prettier and cargo fmt, 120 columns) |
| Before a deploy | `bun run verify-programs`: the devnet programs the adapter calls still run the pinned bytes (sha256, deploy slot) |

Conventions (what must not move, commit style, safety rules) are in [CLAUDE.md](CLAUDE.md), which coding agents read
too ([AGENTS.md](AGENTS.md) points to it).

Read a window (one Reading as JSON on stdout, diagnostics on stderr). `bun run parallax` runs this checkout's CLI; don't
use `bunx parallax`, which outside a checkout fetches an unrelated npm package of the same name:

```sh
bun run parallax read --spec specs/<hash>.json --start 2026-12-03T22:44:00Z --source youtube:<id>                  # from YouTube
bun run parallax read --spec specs/<hash>.json --start 2026-12-03T22:44:00Z --source youtube:<id> --segments <dir> # from a capture
bun run parallax spec add my-spec.json                                                       # -> specs/<hash>.json
```

The engine's golden tests need the captured windows they pin (segments are not committed):
`bun packages/engine/scripts/fixtures.ts materialize --from <dir with the captures>` copies them in, sha256-verified.

Verify a spec without any tooling:

```sh
(printf 'parallax/spec/v1\n'; cat specs/<hash>.json) | shasum -a 256
```

## Security and license

Report vulnerabilities privately: [SECURITY.md](SECURITY.md). Apache-2.0: [LICENSE](LICENSE). The upstream pm-AMM the
adapter calls is MIT and is not built here ([programs/idls](programs/idls)).
