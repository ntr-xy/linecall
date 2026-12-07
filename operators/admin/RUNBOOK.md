# Parallax admin runbook

How the fresh oracle and pm-AMM adapter deployment is brought up with `parallax-admin`, how the deployment it replaces
is wound down, and which command does what afterwards. Every `parallax-admin` command prints the RPC hosts and the
genesis hash it is bound to, then its plan, and sends nothing without `--apply`: read the plan, then re-run with
`--apply`.

## Deployments

| Deployment     | Oracle                                         | pm-AMM adapter                                 |
| -------------- | ---------------------------------------------- | ---------------------------------------------- |
| new (this one) | `2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ` | `83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2` |
| old (to close) | `FzYFZHm1g7LDijv1pU6ivMaopJ1o6Virw9rTjdaqbiYH` | `7tBzRLqM7uYbix54XXmGxxDYXLXYm4syV1TMUvw3qHBi` |

The new ids are `declare_id!` in `programs/*/src/lib.rs`, `Anchor.toml` and the IDLs in `packages/chain/idl/`; every
operator tool and product app reaches them through `@parallax/chain`. Account layouts changed between the two, so nothing is migrated: the new
deployment starts empty, and the old one runs on until its feed is retired and settled.

Keys stay outside every checkout and are referred to here by path only: program keypairs in `$PARALLAX_KEYS_DIR`
(default `.keys/` of the main checkout, gitignored; the replaced programs' keypairs are kept there as
`*-keypair.v2.json`), wallets wherever the operator keeps them. The deploying wallet becomes both programs' upgrade
authority, and only the oracle's upgrade authority may create its config, so `setup` is signed with that wallet.

## 1. Deploy the new programs

Budget, from the measured rent of about 2.58 SOL per MB of program data (`solana rent`; the old programs' ProgramData
accounts match it): the oracle build is about 687 KB, so its ProgramData keeps about 1.77 SOL, and while it deploys a
buffer of the same size is held as well (about 3.55 SOL at the peak, returned when the deploy completes); the adapter
is about 277 KB, about 0.72 SOL kept and 1.43 SOL at its peak. Deployed one after the other, oracle first, that is
about 2.5 SOL kept and about 3.55 SOL at the peak, plus fees. Recompute from `ls -l target/deploy/*.so` if the builds
change.

1. Build: `scripts/build-sbf.sh oracle`, then `scripts/build-sbf.sh pmamm`. Each installs its program keypair from
   `$PARALLAX_KEYS_DIR` after checking that it matches `declare_id!`, and refuses any other.
2. Check that the third-party programs the adapter calls still run the pinned bytes: `bun run verify-programs`.
3. Deploy the oracle, then the adapter, with the wallet that becomes the upgrade authority, named explicitly (without
   `-k` the CLI's default keypair pays and becomes the upgrade authority):
   `solana program deploy target/deploy/oracle.so --program-id $PARALLAX_KEYS_DIR/oracle-keypair.json -k <wallet> -u devnet`,
   then
   `solana program deploy target/deploy/pmamm.so --program-id $PARALLAX_KEYS_DIR/pmamm-keypair.json -k <wallet> -u devnet`.
   `solana program show <program id> -u devnet` must then name the wallet as `Authority`. If a deploy fails midway,
   recover or close its buffer (`solana program show --buffers --buffer-authority <wallet> -u devnet`) before retrying.
4. Publish each program's IDL with the same wallet (Program Metadata Program, canonical `idl` seed; this is what Solana
   Explorer and other clients read to decode instructions, accounts and events; without it every transaction shows as
   "Unknown Program: Unknown Instruction"):
   `anchor idl init <program id> --filepath packages/chain/idl/<program>.json --provider.cluster devnet --provider.wallet <wallet>`
   on a first deploy, `anchor idl upgrade` instead after a program upgrade. Then `anchor idl fetch <program id>
   --provider.cluster devnet` must equal the committed IDL. Rent is about 0.05 SOL for both (compressed); `anchor idl
   close` returns it. Done for the current deployment on 2026-12-07 (metadata 6A7dmoe7… oracle, GM8EdpqK… adapter).
5. Tell the watch who may upgrade the programs: in the machine's watch config (`~/.parallax/v3/watch.json`, format in
   `product/ops/watch.example.json`) set `programs` to each program's upgrade authority by name (`oracle`, `pmamm`; null
   for an immutable one). It alerts when what the API reads differs. A watch from a commit that reads `programs` refuses
   to start without it, so set it before deploying such a watch (`bun product/ops/src/main.ts --only watch`).

Every `parallax-admin` plan refuses unless both programs are deployed at these ids, executable and owned by the
upgradeable loader.

## 2. Set up the deployment

1. Write the manifest (`operators/admin/src/manifest.ts` documents it): the config's parameters; each feed (name, tag,
   spec file `<hash>.json`, source `youtube:<id>`, source operator, hours as a string such as `"all"`, `"13-1"` or
   `"0x…"`, cadence, offset, quorum, tolerance, rewarded); the Verifier accounts to approve. `genesisHash` is optional
   (default devnet's); `--genesis`, if given, must agree with it.
2. Fund the wallet's collateral (mock USDC) account with every new feed's bond: the plan says how much.
3. First pass: `parallax-admin setup manifest.json --key <path to the wallet keypair>`, read the plan, then the same
   with `--apply`. It creates the config, registers and vets the feeds and sets their terms. Verifiers that have not
   registered yet are listed as pending approvals, not refused.
4. The verifiers register from the new checkout (`parallax-verifier register --key <path to its authority keypair>
--stake <tokens>`), each printing its Verifier account.
5. Second pass: add the printed Verifier accounts to the manifest's `verifiers`, then
   `parallax-admin setup manifest.json --key <…>` again (it approves the listed verifiers that have
   registered and is otherwise a no-op), or approve one at a time with
   `parallax-admin approve-verifier <verifier account> --key <…> --apply`. Anything setup must not change is refused
   with the command that changes it.
6. Start the new keeper and verifiers from the new checkout, with fresh data directories and a fresh keeper status
   file and pause list: nothing of the old deployment's local state applies to the new one. Each verifier's specs
   directory (`--specs`, default the checkout's `specs/`) must hold every feed's spec `<hash>.json` and its view
   blobs under `blobs/`; a missing one makes every read of that feed refuse and the verifier abstain. The keeper's
   wallet pays every round's rent and each market's (about 0.03 SOL, never returned) and seeds each market with
   `markets.seedUsdc` mUSDC: fund it with both (it alerts below `alerts.lowSol` and `alerts.lowUsdc`).
7. Expect rounds from the first keeper tick, and no market for hours: the adapter opens one only on a window whose
   feed history is eligible (`FeedPricing::check_eligible` in `programs/oracle/src/odds.rs`): at least 24 recorded
   rounds in the stats epoch with at most 10% failed and 12 clean, and at least 3 finalized rounds in the window's UTC
   hour with a mean of at least 10. At a 10-minute cadence the first market can open about 4 hours after the first
   round, and each hour of the day only once three of its windows have finalized. Until then the keeper logs each
   refused window once (`ineligibleFeedHistory`, `ineligibleHourHistory`, …) and moves on.

## 3. The switch, and winding down the old deployment

While both run, the old deployment's verifiers and keeper must run from a **separate checkout** pinned to the old
main, the commit they were started from (its `packages/chain/idl/` names `FzYF…` and `7tBz…`; this checkout's IDLs
have named the new ids since `23d7ba5`). Never run them from this checkout: its `@parallax/chain` talks to the new
ids. Give the two sets of processes separate data directories and status files, but the same engine lock (`--lock`,
default `~/.parallax/engine.lock`): it is machine-wide so that reads never overlap, and overlapping reads miss commit
deadlines (in the slice 8 rehearsal one concurrent read slowed a live verifier's from about 190 s to 265 s, and two
live verifiers abstained on that window). One machine reads about one window every 3 to 4 minutes, and the old feed's
three verifiers already take most of every 10 minutes: run the new verifiers on another machine, or start them only
as the old ones stop.

The old feed `tokyo-yasukuni` is not retired: its bond is a free devnet stake token, and once the old programs are
closed no round can be opened or settled on it. Closing a program does not delete the accounts it owns: they stay
readable over RPC, so the old history remains readable but frozen. Their rent, however, can never be reclaimed after
the close (only the closed program could close them), so every account that can be closed is closed first. The order:

1. In the old deployment, stop new markets on `tokyo-yasukuni` (the old keeper's pause list) and let its open markets
   resolve.
2. Stop opening new rounds, and let every old round settle (rounds open up to the lead ahead, about 2 hours, and
   settle a round's phases after their window). If the old keeper cannot stop opening while it still cranks, keep it
   running; the last round is then the last window it opened.
3. Each old verifier, from the old checkout, closes its commits, claims its rewards and withdraws its stake
   (`parallax-verifier claim` and `parallax-verifier withdraw`); then stop the old verifiers.
4. Keep the old keeper running until it has closed every settled round. The old config's round retention is 24 hours
   after settlement, so this takes at least 24 hours after the last window. The check before going on: list the old
   oracle's Round and Commit accounts with `getProgramAccounts` on `FzYFZHm1g7LDijv1pU6ivMaopJ1o6Virw9rTjdaqbiYH`
   (from the old checkout, `@parallax/chain`'s `allOracleAccounts(chain, "round")` and
   `allOracleAccounts(chain, "commit")`, or the RPC method directly with each account type's discriminator as a
   memcmp filter at offset 0). None may be left except those that cannot be closed (a round a market still follows,
   for instance); write down each one left and why. Then stop the old keeper.
5. Empty the old treasury (the slashed stake) to the config authority with `withdraw_treasury`. The old checkout has
   no `parallax-admin`; run this from its root with the config authority's keypair (it sends only if the treasury holds
   anything):

   ```sh
   KEY=<path to the config authority keypair> bun -e '
   import { DEVNET_GENESIS_HASH, endpointsFromEnv, fetchConfig, oracleIx, oraclePda, RpcChain, tokenBalance } from "@parallax/chain";
   import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
   import { Keypair } from "@solana/web3.js";
   const key = Keypair.fromSecretKey(Uint8Array.from(await Bun.file(process.env.KEY).json()));
   const chain = new RpcChain({ endpoints: endpointsFromEnv() });
   await chain.checkCluster(DEVNET_GENESIS_HASH);
   const { mint } = await fetchConfig(chain);
   const amount = await tokenBalance(chain, oraclePda.treasury(mint));
   console.log(`treasury ${oraclePda.treasury(mint).toBase58()} holds ${amount}`);
   if (amount) {
     const destination = getAssociatedTokenAddressSync(mint, key.publicKey);
     console.log(await chain.send([
       createAssociatedTokenAccountIdempotentInstruction(key.publicKey, destination, key.publicKey, mint),
       await oracleIx.withdrawTreasury({ authority: key.publicKey, mint, destination, amount }),
     ], [key]));
   }'
   ```

6. List the old adapter's Market accounts (`allMarkets(chain)` from the old checkout, or `getProgramAccounts` on
   `7tBzRLqM7uYbix54XXmGxxDYXLXYm4syV1TMUvw3qHBi`). The adapter has no instruction that closes one, so each is
   stranded at the close with its rent: write each down. Every one must be resolved first (step 1): a pm-AMM market
   whose adapter is closed can never resolve.
7. Only then close both old programs with their upgrade authority:
   `solana program close FzYFZHm1g7LDijv1pU6ivMaopJ1o6Virw9rTjdaqbiYH --bypass-warning -u devnet` and
   `solana program close 7tBzRLqM7uYbix54XXmGxxDYXLXYm4syV1TMUvw3qHBi --bypass-warning -u devnet`. This returns the
   rent of their ProgramData accounts, about 2.1 SOL together (an earlier note's 5.8 SOL was wrong). It cannot be
   undone: the ids can never be deployed again and every later transaction to them fails. Any account still open at
   the close (config, pool, vaults, feed, any round or commit left, any stake not withdrawn) keeps its rent and
   balance stranded for good.

## Rehearsing on a local validator

§1 and §2 run unchanged against a `solana-test-validator`, with these differences (from the slice 8 rehearsal):

- Start it with devnet's programs and feature set, and devnet's collateral mint under a key you hold:

  ```sh
  solana-test-validator --ledger <dir> --rpc-port 18899 --faucet-port 19900 --gossip-port 18001 \
    --dynamic-port-range 18002-18040 --url devnet --clone-feature-set \
    --clone-upgradeable-program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y \
    --clone-upgradeable-program metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s \
    --account 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ <mint.json>
  ```

  `<mint.json>` is `solana account 3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ -u devnet --output json` with the
  mint authority (data bytes 4..36) replaced by the rehearsal wallet and the supply (bytes 36..44) zeroed, so the
  wallet can mint the bonds, stakes and the keeper's seed. The adapter pins this mint, so a mint at any other address
  cannot stand in for it.
- pm-AMM pays half of each swap's fee to its DAO's token account `8b3zL2mXyVC33xuobCRcDhSGxzFHm61HJvZWDEyYm7Dp`
  (the associated account of `4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph` for the mint): create it before a trade.
- Rent: even with `--clone-feature-set` the validator charges the legacy 6,960 lamports per byte (devnet's 2,575 comes
  from features activated after its genesis, which a new genesis does not replay), so the deploys cost about 2.7
  times §1's budget: the oracle about 4.79 SOL kept and 9.6 SOL at its peak, the adapter about 1.93 SOL.
- Point every command at it: `SOLANA_RPC=http://127.0.0.1:18899`; the validator's genesis hash
  (`solana genesis-hash -u http://127.0.0.1:18899`) as the manifest's `genesisHash` (or `--genesis`) for
  `parallax-admin`, and as `SOLANA_GENESIS` for `parallax-verifier run`.
- Never point a rehearsal at a live deployment's data directories, status file or engine lock. A real read pins 8
  detector threads, so on a machine that also runs live verifiers the rehearsal's reads slow theirs (from about 190 s
  to 265 s in slice 8, and they missed commit deadlines): there, give the verifiers a `--lock` of the rehearsal's own
  and a stand-in engine (`PARALLAX_ENGINE`) that prints a valid Reading for the window, or rehearse on another machine.
- A market needs hours of history (§2 step 7). To reach one sooner, stop the first validator and start a second from
  its accounts (`solana account <address> --output json` for the config, pool, vaults, feeds, Verifier accounts and
  token accounts, each passed as `--account`, with the programs as `--upgradeable-program <id> <.so> <wallet>`), the
  feed's `clean_rounds`, `failures` and the hour's histogram entry rewritten in place, and the Verifier accounts'
  `open_commits` and `exposure` zeroed (their Commit accounts are not carried over). Mark what this skipped.
- A swap costs about 530k compute units (the deposit about the same), so a swap transaction needs a compute-unit limit
  above the 200k per-instruction default.
- `--warp-slot` does not move the validator's clock (it follows vote timestamps), so round retention (12 h at the
  least) cannot be waited out locally: closing settled rounds is not rehearsable on a local validator.

## Commands

| Command                                                  | Signed by        | Notes                                                                                                               |
| -------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| `setup <manifest.json>`                                  | config authority | creates and converges; refuses other drift, naming the command that changes it                                      |
| `update-config <params.json>`                            | config authority | the manifest's `config` block on its own; existing feeds keep their quorum and tolerance                            |
| `approve-verifier <verifier>`, `revoke-verifier`         | config authority | the Verifier account, not its authority; a revoked verifier's open commits still settle                             |
| `set-rewarded <feed> true\|false`                        | config authority | `false` hands custody back to the creator, who can then change the spec or hours or retire it under open markets    |
| `update-feed-spec <feed> <spec.json> [--spec-uri <uri>]` | feed custodian   | a new stats epoch; open markets on the old spec are pushed to NO: pause the feed in the keeper and let them resolve |
| `set-feed-spec-uri <feed> <uri>`                         | feed creator     | where the spec is published; the spec itself is unchanged                                                           |
| `retire-feed <feed>`                                     | feed custodian   | cannot be undone; later windows' markets resolve NO; the bond returns to the creator                                |
| `set-source <feed> youtube:<id>`                         | source operator  | only while its appointer is the feed's custodian                                                                    |
| `set-source-operator <feed> <pubkey>`                    | feed custodian   | re-arms a stale operator after a change of custody                                                                  |
| `set-hours <feed> <hours>`                               | feed custodian   | a new stats epoch                                                                                                   |
| `sync-rounds <feed>`                                     | anyone           | rounds still on an old source, before their windows; the keeper does this every tick                                |

The feed custodian is the creator while the feed is unrewarded and the config authority once it is rewarded
(`Feed::custodian`). Any change of custody (vetting, un-vetting, a new config authority) leaves the source operator
stale until the new custodian appoints one; `setup` and `set-source` report it.
