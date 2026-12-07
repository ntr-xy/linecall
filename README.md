# Parallax

A camera-count oracle and prediction markets on Solana devnet. Independent verifiers each count vehicles crossing a
line on a public live camera over a fixed window, commit and reveal their counts on-chain, and markets settle on the
agreed count. Anyone can rerun a reading with one command.

## Live on devnet

| | |
|---|---|
| Oracle program | `2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ` |
| pm-AMM adapter program | `83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2` |
| Feed | `tokyo-yasukuni` (`Mm8Wv5ngEUeQg1U2wyW6V348TCnKBGkZAH5HbFSwPbP`): vehicles crossing a line in Kabukicho, Tokyo, in 60 s windows every 15 min, 08:00–20:00 UTC (the camera's night hours) |
| Collateral | mock USDC `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` (play money: players get a stake from the API's drip, whose pool ops fills from the pm-AMM devnet faucet) |

A market opens on every round once the feed has history for that hour of day: "Will verifiers observe more than K
vehicles between hh:mm and hh:mm (or the next scheduled window if this one fails)?"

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
- **The programs are upgradeable** by a single devnet key, which is also the config authority.

## Check a round yourself

```sh
curl -s https://<api>/v1/rounds/<round address>        # its window, spec hash, source, commits and reveals
bunx parallax read --spec specs/<spec hash>.json --start <window start, ISO> --source <the round's source>
```

The reading's `value` and `evidenceRoot` should match the reveals. A reading can differ when YouTube no longer serves
the window (its DVR keeps about an hour), so check recent rounds.

## Layout

| Path | What |
|---|---|
| `crates/parallax-core` | Rust, `no_std`: Q48 LMSR, commitment and evidence layouts, spec hash, reading status |
| `packages/core` | TypeScript mirror (`@parallax/core`): spec and reading schemas, JCS, hashes, MPEG-TS video payload |
| `packages/engine` | the reading engine and `parallax` CLI: segment sources, ffmpeg decode, YOLOX on ONNX Runtime, line crossing |
| `vectors/` | golden vectors both implementations must pass, written by an independent reference |
| `programs/` | Anchor programs (SBPFv3); `pmamm` is the pm-AMM adapter |
| `tests/` | workspace test crates; `tests/pmamm` runs the adapter in LiteSVM |
| `idls/` | vendored IDLs of programs we CPI (`pm_amm.json`, upstream bytes) |
| `fixtures/` | `programs.json`: sha256 of the devnet program binaries LiteSVM tests load; the binaries are fetched |
| `specs/` | content-addressed specs: `specs/<hash>.json`, blobs in `specs/blobs/<sha256>` |
| `models/` | detector manifest (`manifest.json`); model files are fetched, not committed |
| `scripts/` | toolchain install, SBF build, model fetch, the full check |

## Setup

```sh
scripts/install-toolchain.sh   # Agave 4.4.2, anchor-cli 1.2.2, yt-dlp, deno into .tools/; checks bun, ffmpeg, rustc
bun install
bun run fetch-models           # models in models/manifest.json, sha256-verified; exported ones need uv, git, network
bun run fetch-programs         # pinned program binaries (fixtures/programs.json) from the local sha256 cache; devnet on first use
scripts/check.sh               # vectors, fmt, clippy, Rust and TS tests, dependency pins
```

Before a deploy, `bun run verify-programs` checks that the devnet programs we CPI still run the pinned bytes (sha256
and deploy slot).

Programs build with `scripts/build-sbf.sh <name>` (pinned `cargo-build-sbf --arch v3`, then `anchor idl build`).

Read a window (one Reading as JSON on stdout, diagnostics on stderr):

```sh
bunx parallax read --spec specs/<hash>.json --start 2026-12-03T22:44:00Z --source youtube:<id>                  # from YouTube
bunx parallax read --spec specs/<hash>.json --start 2026-12-03T22:44:00Z --source youtube:<id> --segments <dir> # from a capture
bunx parallax spec add my-spec.json                                                       # -> specs/<hash>.json
```

The engine's golden tests need the captured windows they pin (segments are not committed):
`bun packages/engine/scripts/fixtures.ts materialize --from <dir with the captures>` copies them in, sha256-verified.

Verify a spec without any tooling:

```sh
(printf 'parallax/spec/v1\n'; cat specs/<hash>.json) | shasum -a 256
```
