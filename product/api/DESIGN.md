# Parallax API: design (lane B, slices B1-B4)

Replaces the API whose review failed on 4 Dec (index poisoning by bundled transactions, order-dependent backfill,
unbounded drip spend, a fakeable leaderboard, request-driven RPC, no liveness route). Architecture §12 ("API/indexer",
"Leaderboard", "Drip", "Events via emit_cpi") decides the rules; this note says how the code meets them.

## 1. Sources of truth

| What                                                                                                                                            | Source                                                                                                                                                                      | Stored as                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current state: feeds, rounds, commits, verifiers, adapter markets, our pm-AMM markets with their mints' supplies and vault, liquidity positions | **accounts**, read at `finalized` by a periodic reconcile (getProgramAccounts / getMultipleAccounts)                                                                        | `*_accounts` tables: the raw account bytes, replaced wholesale each reconcile (a closed account disappears); liquidity positions per market when due (§2 cost) |
| Our programs' deployments: loader, upgrade authority, deploy slot, published IDL                                                                | **accounts**: the programs, their ProgramData headers (a data slice) and IDL metadata accounts, read by a job of its own every `PARALLAX_PROGRAMS_SECS` (`readDeployments`) | `program_deployments`: the last successful read, replaced wholesale; `program_reads`: the last attempt                                                         |
| History of our programs (oracle, adapter)                                                                                                       | **CPI events** (`emit_cpi!`) decoded by `@parallax/chain`'s `transactionEvents`                                                                                             | `events`, keyed `(signature, position)`                                                                                                                        |
| Trades and every other pm-AMM token flow on our markets                                                                                         | **pm-AMM instructions** on our markets, attributed per instruction (§3)                                                                                                     | `pm_flows`, keyed `(signature, instruction, inner)`                                                                                                            |

No log is parsed anywhere. Nothing derived from an event is ever used as current state while the account exists; an
event is history only (a round closed after retention is served from its `roundOpened`/`roundFinalized` events).
Request handlers read SQLite only: no request reaches the RPC (the old API's per-request snapshot reads were an
amplifier), except `POST /v1/drip`, which must send (§7), behind its own limits.

## 2. Ingestion: order-independent and idempotent

- **Addresses followed:** the oracle program, the adapter program, and every pm-AMM market that is ours. A pm-AMM
  market is ours iff an adapter `Market` account names it (accounts) or a `marketOpened` event names it (history);
  only the adapter can create those. When a market becomes known its history is read from the beginning.
- **Per address:** `getSignaturesForAddress` at `finalized`, newer than what is already listed (the cursor after a
  restart), then each transaction oldest first, `getTransaction` at `finalized` (JSON encoding, which keeps inner
  instructions' stack heights), both through `@parallax/chain`'s `ChainHistory` (`RpcChain`; `LiteSvmChain` in tests).
  A transaction's rows and the cursor move in one SQLite transaction. A response whose inner instructions lack stack
  heights is refused (not a halt: nothing is kept, the pass fails and the next poll fetches it again; §3 step 3).
- **Each signature is fetched at most once**, whichever addresses list it: a transaction with a row is not fetched
  again. A successful transaction that executed pm-AMM keeps its recorded form (`pm_amm_transactions`, the
  getTransaction JSON), and when another address lists it, it is re-attributed from that against our markets now (the
  set may have grown). A transaction that executed no pm-AMM instruction can yield no flows whatever the set, so its
  row is the whole record. A **failed** listing (`err` set) is recorded from the listing (slot, block time) without a
  fetch.
- **Bounded per pass:** each address ingests at most `PARALLAX_HISTORY_PER_ADDRESS` (default 100) transactions per
  poll, its cursor advancing; the rest wait for the next poll. The listing is held in memory (at most 5000 signatures
  per address, the oldest; a longer backlog is listed again from the cursor once those are ingested). The addresses
  take turns in one cycle (the oracle, the adapter, then the markets): every pass starts after the address whose turn
  began last, so a pass cut short (the RPC budget, §2a) resumes after the address it was cut in, never with it again.
  A flood naming one address therefore delays the others by at most one poll (§2a), and one naming every followed
  address costs one fetch per transaction.
- **What a transaction yields is a pure function of its bytes and the set of our markets:** the transaction row
  (slot, block time, ok/failed), its events (`(signature, position)`), its pm-AMM flows on our markets
  (`(signature, instruction, inner)`). Rows are insert-or-ignore, so re-reading a transaction (it appears in several
  addresses' histories, a restart re-lists it) changes nothing. Flows for market M from transaction T are written
  whenever T is read while M is known; T is in M's history, which is read in full once M is known, so the final rows
  are "every flow on every known market", whatever the order. Backfill and live are one code path (a poll); WS
  notifications, when added, only trigger a poll.
- **Failed transactions** (`meta.err != null`) yield a transaction row and nothing else, though their inner
  instructions record events of the instructions that ran before the failure.
- **Halting:** `transactionEvents` throwing `EventDecodeError` (an event authenticated by our program's event
  authority that does not decode exactly, or a transaction whose inner instructions cannot be read in full), or a
  pm-AMM instruction on our market that cannot be attributed (§3), halts that address at that signature: nothing of
  it is written, the cursor stays on the last transaction ingested, the halt is recorded (`halts`), logged at ERROR and
  reported by `/v1/health` (503). The next poll retries it from the bytes held (a restart, e.g. with a fixed decoder,
  fetches it again). Other addresses continue. A halt is never skipped silently: skipping an event of ours would make
  history wrong.
- **Cadence:** history of the programs and of live markets every poll (`PARALLAX_POLL_SECS`, 15 s); the reconcile
  every `PARALLAX_RECONCILE_SECS` (60 s), as one scan of every oracle account (split by discriminator) and one of the
  adapter's Markets; a live market's liquidity positions every `PARALLAX_LP_POLL_SECS` (600 s). A **resolved** market's
  history and positions are read every `PARALLAX_SETTLED_POLL_SECS` (6 h; its state then changes only by claims and
  redemptions, which do not change anyone's profit); still read, so history stays complete.
- **Finalized only:** history, cursors and account reads are at `finalized`, so nothing rolls back under the index.

## 2a. RPC budget

The Helius key (Developer plan: 10M credits a month, 50 requests/s) is shared by the verifiers, the keeper and the
API. Helius credits (2026 table): `getProgramAccounts` 10; `getMultipleAccounts`, `getAccountInfo`,
`getSignaturesForAddress`, `getTransaction` 1 each.

**Steady state**, from architecture §12 and the keeper's defaults: 3 feeds at a 15-min cadence (288 rounds a day,
about 12 oracle transactions each: open, 3 commits, 3 reveals, finalize, 3 commit closes, close), one market per feed
per 12 h (6 a day; L ≤ 3 live at once; about 180 resolved after a month, R ≈ 90 on average), trades assumed ≤ 500 a
day. A month is 2,592,000 s.

| Work                                                                                      | Interval | Credits each | Per month                    |
| ----------------------------------------------------------------------------------------- | -------- | ------------ | ---------------------------- |
| Reconcile: oracle scan 10, adapter scan 10, clock 1, mints and vaults ⌈4·markets/100⌉ ≈ 4 | 60 s     | 25           | 1,080,000                    |
| Programs: their accounts and IDL metadata 1, ProgramData headers 1                        | 300 s    | 2            | 17,280                       |
| Live markets' liquidity positions: L × 10                                                 | 600 s    | 30           | 129,600                      |
| Resolved markets: positions 10 + listing 1, × R                                           | 6 h      | 990          | 118,800                      |
| Listings: oracle, adapter, L live markets                                                 | 15 s     | 5            | 864,000                      |
| `getTransaction`: ~3,500 oracle + ~500 pm-AMM a day, once each                            |          | 1            | 120,000                      |
| **Total**                                                                                 |          |              | **≈ 2.3M (23% of the plan)** |

That is ≈ 78k credits a day and ≈ 0.46 requests/s on average (bursts of ~10 per poll). The previous cadence (five
scans and every live market's positions at every 15-s poll) was ≈ 14.7M a month: more than the plan alone.

**Enforced** (`budget.ts`): every indexer call is paid from a budget of `PARALLAX_RPC_CREDITS_PER_DAY` (default
100,000, i.e. ≤ 3.0M a month, 30% of the plan: the steady state plus ~22k a day of catch-up) at most
`PARALLAX_RPC_RPS` requests a second (default 10, 20% of the plan's rate; calls wait their turn). Credits refill
continuously, at most a day's worth banked (a fresh index backfills from that). History (listings, fetches: what a
flood inflates) stops while fewer than a reserve of 1/24 of the daily budget (≈ 4,200 credits, ≈ 2.8 h of reconciles)
is left; the reconcile may spend the reserve. A refused call ends the pass, reported failed by `/v1/health`, and the
next poll resumes when credits have refilled. So a flood costs at most the API's share, never the verifiers' or the
keeper's. (The drip's own RPC reads are bounded by the drip's limits, plus one balance read every 30 s, §7.)

**What a flood can do to the index.** Each successful transaction naming a followed address costs one
`getTransaction` credit (once, whichever addresses list it; listings add 1 per 1000); a failed one costs nothing (it
is recorded from its listing). The steady state needs ≈ 77,700 credits a day, so the default budget leaves a headroom of
≈ 22,300 a day. A flood of more than **≈ 22,300 successful transactions a day (≈ 15 a minute, ≈ 0.26 a second) costs
≈ 0.11 SOL a day in base fees**, free on devnet, and keeps the history of the addresses it names behind **for as
long as it lasts**, not for a bounded delay: the backlog grows by the excess, and drains at the headroom rate once the
flood stops. A slower flood is absorbed. The reconcile needs ≈ 43,900 a day and the programs read ≈ 580, and history stops at the reserve, so current state never starves.

- **Stays fresh** (accounts, every reconcile): feeds, live rounds with their commits, phases and outcomes, verifiers,
  adapter markets, pm-AMM state (prices, quotes, eligibility), liquidity positions, and readings (§5a: decided from the
  commits the reconciles saw).
- **Goes stale** (history of the flooded address only): a pass reads every followed address in one round-robin
  cycle (the oracle, the adapter, then the markets), each at most `perAddressPerPass` transactions, and ends at the
  first refused call; the next pass starts **after** the address it was cut in (a turn counts once it begins). So the
  flooded address is cut every pass and takes what the others leave, while every other address is read in full each
  pass: from the second pass that meets the flood (the first is cut at the flooded address, so the addresses after it
  in the cycle wait one poll), and as long as a poll's refill covers their own new transactions (≈ 11 credits a
  15-s poll after the reconcile's share, against ≈ 6 needed). What stays behind is that address's history only: the
  oracle's (rounds closed after retention, served from events; round transactions and commit settlements; stats),
  the adapter's (market openings and resolutions), or one market's flows (its trades, volume, and its part of the
  leaderboard and wallets). A transaction naming several addresses is fetched once, by the first turn that reaches
  it. Floods of distinct transactions on k addresses cut the passes in turn, so the others are read at least every k
  polls.
- **Reported:** every pass cut by the budget fails, so `/v1/health` answers 503 with the history pass's error ("the
  RPC credit budget is spent for now ...") for as long as the flood keeps history at the reserve.

## 3. Per-instruction attribution

**Our programs' events:** `EventLocation.instruction` is the top-level instruction whose inner instructions hold the
event. Events are history keyed by `(signature, position)`; no event is interpreted in the context of another
transaction's events (no "round must already be indexed" projection: that coupling was the old poisoning and
order-dependence).

**pm-AMM (upstream, no events):** for every executed instruction of the pm-AMM program, top-level or invoked by CPI:

1. Decode it with pm-AMM's vendored IDL. Its accounts are named by their **IDL slots only**; accounts past the IDL's
   list (Anchor's remaining accounts, which the program ignores) are never read, since anyone can append any account
   to any instruction. It is **on our market** iff the account in its `market` slot is ours. Any other pm-AMM
   instruction (another market, no `market` slot, or not decodable with the IDL) is ignored, unless an SPL Token
   instruction in its own subtree (step 3), outside the subtree of an instruction on our market, names one of our
   markets' guarded accounts: the market (the authority of its vault and mints), its vault, its YES or NO mint. Then it
   halts (a token flow on our market the ledger cannot place). Upstream pm-AMM reaches those accounts only through the
   `market` slot, so that halt needs a program bug; it is not reachable by appending accounts. (Superseded rule: halting
   whenever one of our markets appeared in any other position let anyone stop the oracle's history with one
   transaction naming our market and the oracle program as remaining accounts.)
2. `swap`, `redeem_pair`, `claim_winnings`, `deposit_liquidity`, `withdraw_liquidity`, `claim_lp_residuals` have
   flows. Any other pm-AMM instruction on our market is ignored if its own subtree (step 3) moves no tokens (`accrue`,
   `resolve_market`, `initialize_market`, and the permissionless `suggest_l_zero`: halting on those would let anyone
   stop the index), and halts if it does (the ledger would be incomplete).
3. Its **own subtree** is the inner instructions it invoked: for a top-level instruction, every inner instruction
   recorded under its index; for one invoked by CPI at stack height h, the inner instructions after it with stack
   height > h, up to the first with height <= h. A `getTransaction` response with any inner instruction lacking its
   stack height is **refused**, not read (§2): every transaction of our programs records them, so it is an incomplete
   answer; the pass fails (`/v1/health` reports it) and the next poll fetches it again.
   Instructions outside the subtree (other swaps, transfers, other programs) never count.
4. The flows are the **net SPL Token movements in that subtree** (`Transfer`, `TransferChecked`, `MintTo`,
   `MintToChecked`, `Burn`, `BurnChecked`, decoded by `@solana/spl-token`) on the instruction's own
   `user_collateral`, `user_yes`, `user_no` accounts (those it has), in base units. Those accounts must be pairwise
   distinct (Anchor already refuses duplicate mutable accounts; otherwise halt).
5. The **trader** is the instruction's `signer` (pm-AMM's `swap` requires the user token accounts to be the signer's;
   should any instruction pay into another's account, that is the signer's trade followed by a gift, which earns the
   recipient nothing).

Why not the transaction's pre/post token balances: they are per transaction. With two swaps of one trader, or a
swap plus a side transfer into the trader's account, in one transaction, they cannot be split per instruction (the old
leaderboard counted a bundled 15 USDC transfer as trading profit; the old indexer refused multi-market transactions,
which let anyone poison it). The subtree's own token instructions are exact per instruction. (This follows the evidence
rather than the brief's wording, which asked for balance deltas.)

## 4. Quotes and the leaderboard

**pm-AMM's maths** are mirrored in `@parallax/chain` (`pm-amm-math.ts`) operation for operation from the pinned
upstream source (sparkfun-labs/pm-amm @ d5b407b: I80F48 with the `fixed` crate's rounding, the f64 lookup tables and
their Hermite interpolation, accrual, the swap handler's fees and checks in its order, liquidity withdrawals and
claims). Its vectors come from **executing the pinned binary** in LiteSVM (101 cases: every direction, accrual over
time, withdrawals, claims, five refusals), matched to the base unit and the fixed-point bit. Nothing is re-derived.

**Quote** (`GET /v1/markets/{address}/quote?direction&amount&minOutput`): the swap computed on the market's last
reconciled state (pool, mints' supplies, vault), accrued to the chain time now (the reconcile's clock plus the local
time since), as the program would: output, the 2% fee (on the collateral leg), what the trader receives, the YES price
before and after (the program's own LUT CDF) and the impact. A swap the program would refuse answers 422 with its
error name (`marketExpired`, `insufficientVault`, `slippageExceeded`, ...). The state can be up to one poll old; the
trader's `minOutput` protects the real swap. The trader is assumed not to be the market's authority (our markets'
authority is the adapter PDA). Markets list their current `priceBps` the same way.

**Eligibility** (`GET /v1/feeds/{name}/eligibility?threshold&windowStart`): `oracle::odds::FeedPricing` mirrored in
`@parallax/chain` (`odds.ts`), pinned by vectors the oracle's own Rust writes (3698 cases); tested against the
adapter's `open_market` itself (opens exactly when, and at the price, the API says).

**Leaderboard** (`GET /v1/leaderboard`, `GET /v1/wallets/{address}`). Per wallet W and our market M, from W's
`pm_flows` on M only: `c` = net collateral, `y` = net YES, `n` = net NO; if W holds a liquidity position on M, add the
tokens it would release now: a full `withdraw_liquidity` while M is unresolved, its residuals and surplus
(`claim_lp_residuals`) once resolved (the program refuses withdrawals then). `V(o) = c + y·[o = YES] + n·[o = NO]`.

- **Resolved M** (pm-AMM `resolved`, winning side w): realized profit `V(w)` if `y >= 0` and `n >= 0`, else
  `min(V(YES), V(NO))`. A negative token net means W disposed of tokens the ledger never saw it acquire (received by
  transfer, or from a path we do not record); they are valued at the outcome that makes them worth most, so selling
  or redeeming gifted tokens can never show a gain.
- **Unresolved M, trading open:** unrealized profit = `c` + what exiting now returns: `min(y, n)` pairs redeemed one
  for one, the rest sold in one swap with pm-AMM's maths, against the pool as W's own withdrawal leaves it (a sale the
  program would refuse counts 0). Not the marginal price, which a trader's own last trade moves in its favour; tested
  equal, to the unit, to executing that exit (and the liquidity value to executing the withdrawal).
- **Unresolved M past its end** (awaiting resolution), or any negative token net: `min(V(YES), V(NO))`.
- Profit(W) = Σ over markets, reported as realized + unrealized. Wallets in `PARALLAX_HOUSE_WALLETS` (the keeper's
  liquidity) are not ranked. The ranking is computed at most every 15 s (it runs the maths per ledger).

**Why transfers and the drip cannot fake it:** only flows inside a pm-AMM instruction's own subtree, on its own user
accounts, attributed to its signer, enter the ledger. A collateral transfer (in the same transaction or not), the
drip's SOL and stake, or a mint of collateral is not a pm-AMM flow and never counts. Tokens received by transfer only ever lower
the recipient's figure (rule above). What remains possible, and is disclosed: value moved between wallets one person
controls _through the pool_ (one loses, the other gains, both through recorded trades); with free devnet collateral
this cannot be prevented by any accounting.

## 4a. Arcade initials

A player names itself on the leaderboard with three arcade initials (A–Z, 0–9), picked after a win and **signed by
its wallet**, so only the wallet's owner can name it. `POST /v1/names {wallet, initials, at, signature}`: `signature`
is base58 ed25519 by `wallet` over the UTF-8 bytes of exactly

```
Parallax initials
wallet: <wallet>
initials: <ABC>
at: <unix seconds>
```

The message, the character rule, the denylist (`packages/core/src/initials-denylist.json`, short on purpose) and the
signature check are `@parallax/core`'s (`initials.ts`), which the web app imports to ask the wallet to sign: client and
server cannot drift. Accepted iff, in this order: the client is within its limit (10 claims per client key a minute,
`PARALLAX_NAMES_PER_MIN`, and 4 times that per IPv6 /48, §8; checked before anything is verified; 429
`tooManyAttempts`, Retry-After 60); `wallet` is a canonical base58 public key (400 `invalidWallet`); the initials are
three of A–Z and 0–9 (400 `invalidInitials`) and not denied (422 `deniedInitials`); `at` is within 300 s of the API's
clock either way (422 `clockSkew`); the wallet has **played** (a pm-AMM flow by it is indexed) or the drip funded it (a
pending or landed send), so throwaway keys cannot grow the table (403 `unknownWallet`); the signature verifies, strictly
(RFC 8032, as Solana's runtime does: ZIP-215's lenient rules would accept a forged signature for the eight small-order
"public keys") (401 `badSignature`); and `at` is **after the stored claim's**
(409 `replayed`), so a captured claim can never be replayed over a newer one. The same claim as the stored one again
is 200 and changes nothing. One row per wallet (`initials`), replaced by the newer claim in one statement (an upsert
conditional on `at`). Error bodies are `{error, code}`.

Served as `initials` (null when none) on every `LeaderboardEntry` (looked up when served, so a new claim shows at once
although the ranking is cached 15 s), on each `Trade` (the trader's) and on `Wallet`. Initials name a wallet; they never
enter its figures.

## 5. Storage

SQLite (`bun:sqlite`, WAL), kept from the old API: one process is the only writer, the data is small (hundreds of
rounds per day), and there is nothing to operate. Migrations are versioned in code; a newer database is refused, and a
database with data and migrations pending is first copied to `<db>.pre-migration-<version>`, one per version (restore it to
undo a deploy).
Amounts are stored as decimal TEXT and summed as `bigint` in TypeScript (no `Number` rounding, no refusal of large
values, which an attacker could trigger). Stored: account bytes (current state), events (JSON of the decoded event),
pm-AMM flows, transactions, cursors, halts, readings, the drip's sends, arcade initials (§4a), and every commit the
reconciles saw (`commits_seen`, with the rounds they saw whole, `commit_sets`; §5a). Recomputed per request: phases
(from the reconcile's chain time), feed schedule (next operating window), market aggregates, quotes, eligibility, the leaderboard (cached 15 s).

## 5a. Readings and failure observations

`POST /v1/rounds/{address}/readings` takes a verifier's signed Reading envelope. Accepted iff: the signature verifies
(`@parallax/core`); the reading is of the round (spec hash, window) and follows that spec (`checkReading`); its
`operator` is the Verifier account's operator (reconciled); the reconciled state is past the round's commit phase (so
every commit is in it, and publishing cannot help anyone commit); and either the verifier committed and revealed and
the reading reveals exactly that (`revealed`), or it did not commit and is approved (`observation`: the signed,
uncommitted failure reading of a verifier that abstained under the commit policy, §12; it explains a NoQuorum on
chain). An observation must carry a failure status: `ok` and `view_mismatch` are footage-derived, which verifiers
commit and reveal, never publish uncommitted (422). A commit not yet revealed (or not yet indexed) is 409 with
`Retry-After`; never revealed, 409.

**Committed or not is decided from accounts, not history** (a flood can keep history behind for as long as it lasts,
§2a). Every reconcile records each Commit account it reads into `commits_seen` (round, verifier, commitment, its reveal
once any read showed one, the latest chain time it was read at), **never pruned** and never cleared when the account
closes. A commit account exists from its commit through the reveal end (closing it needs its round settled, which
needs the reveal end) and then the keeper's close grace (`commitCloseGraceSecs`, 600 s): at least the 120-s reveal
phase, longer than one 60-s reconcile. Commits are capped per round (16) and need an approved verifier, so the table
cannot be spammed. A round is **sealed** (`commit_sets`) when a reconcile at a chain time at or past its commit end
reads its Round account with `commitCount` equal to the commits recorded for it (Round and Commits come from one
`getProgramAccounts` scan; no commit can be made after the commit end). The chain time is the reconcile's Clock read,
taken alongside the scan, not inside it: the same assumption the commit-phase check above makes. Then:

- a commit in `commits_seen` (or among the accounts or events): committed; its reveal is the recorded one (or the
  event's); with none, it is **never revealed** once a read at or past the reveal end showed none (no reveal is
  possible after it) or history covers the reveal phase, else 409 with `Retry-After`;
- no commit and the round sealed: not committed (an observation, if it qualifies);
- no commit and the round not sealed: the reconciles never saw the round whole, i.e. its commits closed before this
  index read them (it **started late**, or every reconcile of the round's reveal phase and grace failed). Then the
  oracle's history decides, only once it is read **past the reveal end with no halt** (the block time of the
  transaction at its cursor is later than the reveal end, so every commit and reveal, all earlier, is indexed); before,
  409 with `Retry-After`. Otherwise a lagging or halted history would let a verifier that committed pass a different
  reading off as an observation.

Stored once per (round, verifier) as the exact canonical JSON (same envelope again: 200; a different one: 409).
Requests never reach the chain: everything is checked against the index. The round itself is read from its account,
which lives at least its 6-h retention; past that, from its `roundOpened` event (history). Limits: 512 KiB body
(64 KiB elsewhere), checked before parsing; 30 posts per client key (§8) per minute (`PARALLAX_READINGS_PER_MIN`),
checked before parsing or verifying.
`GET /v1/rounds/{address}/readings?kind`, `GET /v1/feeds/{name}/observations?before&limit` serve them.

The Reading version lives in one module (`reading-version.ts`): v1 on this branch; v2 (which adds the stream's source,
checked against the Round's) changes that file only.

Specs and blobs (`GET /v1/specs/{hash}`, `GET /v1/blobs/{sha256}`) serve the exact bytes from `PARALLAX_SPECS_DIR`,
only when they hash to their name, as immutable.

## 6. HTTP / WS surface

OpenAPI 3.1 at `/v1/openapi.json`; every route reads SQLite only, except the drip's POST.

| Endpoint                                                                      | Serves                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/feeds`, `GET /v1/feeds/{name}`                                       | Feed accounts: spec (hash, version, uri), cadence/offset, **operating hours** (mask and hours), **stats epoch**, **source** locator and source operator, quorum/tolerance, counters, hour histogram (samples, failures, mean), next operating window |
| `GET /v1/feeds/{name}/eligibility?threshold&windowStart`                      | §4                                                                                                                                                                                                                                                   |
| `GET /v1/feeds/{name}/rounds?before&limit`                                    | round timeline: live Round accounts, plus rounds closed after retention from their events                                                                                                                                                            |
| `GET /v1/rounds/{address}`                                                    | phase, outcome, deadlines, source, commits (accounts, else events), transactions                                                                                                                                                                     |
| `GET /v1/markets?feed&status`, `GET /v1/markets/{address}`                    | adapter Market accounts, `marketOpened` (opening price, id, round), pm-AMM state (resolved, winning side, end, price now), trade count and volume from flows                                                                                         |
| `GET /v1/markets/{address}/quote?direction&amount&minOutput`                  | §4                                                                                                                                                                                                                                                   |
| `GET /v1/markets/{address}/trades?limit`                                      | the market's pm-AMM swaps from flows, newest first (default 20, at most 100): transaction, trader and its initials (§4a), house flag, direction, and the trader's collateral/YES/NO changes (the web app's "live plays")                             |
| `GET /v1/leaderboard?limit`, `GET /v1/wallets/{address}`                      | §4; each with the wallet's arcade initials (§4a)                                                                                                                                                                                                     |
| `POST /v1/names`                                                              | §4a: a wallet's arcade initials, signed by it                                                                                                                                                                                                        |
| `POST/GET /v1/rounds/{address}/readings`, `GET /v1/feeds/{name}/observations` | §5a                                                                                                                                                                                                                                                  |
| `GET /v1/specs/{hash}`, `GET /v1/blobs/{sha256}`                              | §5a                                                                                                                                                                                                                                                  |
| `GET /v1/stats`                                                               | §9                                                                                                                                                                                                                                                   |
| `POST /v1/drip`, `GET /v1/drip`                                               | §7: fee SOL and a play stake of mUSDC for a signed-in player's own wallet; the drip's amounts, budgets and balances                                                                                                                                                     |
| `WS /v1/live`                                                                 | §10 (not in the OpenAPI document, which does not describe WebSockets)                                                                                                                                                                                |
| `GET /v1/livez`                                                               | liveness: the process serves (for load balancers); never looks at the index                                                                                                                                                                          |
| `GET /v1/health`                                                              | readiness: last reconcile and history pass (each must be ok and at most 3 polls + 60 s old: the indexer's lag), halts; 503 when stale, failing or halted; also the programs read (§9), reported only                                                 |

## 7. The drip

`POST /v1/drip {wallet}`, with the player's Privy identity token in the `privy-id-token` header, sends a signed-in
player's own wallet what it needs to play, in **one transaction**: **0.01 SOL** of fee money
(architecture §12 "Drip") and a **play stake of collateral** (`PARALLAX_DRIP_COLLATERAL` base units of `COLLATERAL_MINT`,
devnet's mUSDC with 6 decimals; default 100 mUSDC). Both come from a wallet of its own, whose keypair file is given by
path (`PARALLAX_DRIP_KEYPAIR`; unset, the drip is off and answers 503 `dripDisabled`): the SOL from the wallet, the
collateral from that wallet's own associated collateral account, its **pool**, filled from pm-AMM's devnet faucet
(whose mint authority is not ours): with `PARALLAX_DRIP_REFILL_URL` set, the API asks the faucet for the drip wallet
when the pool covers fewer than `PARALLAX_DRIP_REFILL_BELOW` drips (default 20), at most once an hour (the faucet's
limit per wallet), deciding from the balances the drip last read (`drip-refill.ts`); a refused or failed ask is logged
and the watchdog's `drip.poolLow` stays the operator's signal. The file is read once; neither its bytes nor its path are logged, and a
malformed file is refused without quoting it.

**Why the stake comes from the drip.** Players used to take their collateral from pm-AMM's faucet themselves. It allows
5 calls per IP a day, so a room of players on one network (a judging room) ran dry after the fifth. The pool has no
per-IP limit of its own; the drip's limits below (per client key, per /48, global budgets) are what bound it.

**The transaction**, all paid and signed by the drip wallet: create the player's associated collateral account if the
read found none (the read is of the player's SOL and collateral, with the drip's own balances), `TransferChecked` the
stake from the pool, then transfer the SOL if this send carries any. One transaction, so a player never gets fee SOL
without the stake (a player with SOL and no stake cannot play) nor the reverse: if any part fails, nothing moves but
the fee. (A collateral account closed between the read and the send makes the transfer fail: only the fee is spent,
never more than the recorded cost.)

**Cost.** What a send costs the drip wallet is the SOL it sends, the rent of the player's collateral account when it
creates one (a 165-byte token account; read from the cluster's Rent sysvar once, when the drip opens, not hardcoded) and
the fee (5000 lamports: one signature, no priority fee). That **cost**, decided from the read, is what every send is
recorded at and what the budgets and the reserve count; a send never costs more (an account created by someone else
meanwhile makes it cost less). `GET /v1/drip`'s `cost` is the most one costs (SOL, rent, fee), the unit of
`dripsLeft`. The drip opens once that read succeeds (`drip-opening.ts`): with the RPC down at boot the API starts and serves everything
else, and the drip answers 503 `chainUnavailable` (Retry-After 30) and tries to open again every 30 s. Another process
holding this database's drip (`DripLocked`, below) is no outage a retry mends: it is logged at ERROR once, never
retried, and the drip answers 503 `dripDisabled` ("another process serves this database's drip") for as long as the
process lives. `GET /v1/drip` answers those same 503s while the drip is not serving.
0.01 SOL stays the amount sent because claims close the trader's emptied token accounts, returning their rent to the
trader: that is the client's claim transaction (the web app builds it), not the API's; the API neither builds nor
checks it.

**Who may ask: a signed-in player, for its own wallet**, so that bots minting guest accounts, or naming any
wallet, get nothing. The web app signs players in with Privy and sends the player's **identity token**
(`privy.ts`): a JWT Privy signs (ES256) with the app's keys, published at
`https://auth.privy.io/api/v1/apps/<PARALLAX_PRIVY_APP_ID>/jwks.json` (fetched once and kept a day, and again sooner
only when a token names a key id not among them: a rotation, at most once every 30 s; a failed fetch is
`identityUnavailable`). `PARALLAX_PRIVY_APP_ID` is required whenever `PARALLAX_DRIP_KEYPAIR` is set (the API
refuses to start without it). The token must be valid: Privy's signature, issuer `privy.io`, audience the app id, not
expired (about an hour), a Privy user id as `sub` and `linked_accounts` a JSON list of accounts; no token or an invalid
one is 401 `signInRequired` (the web app asks the player to sign in, or refreshes the token). The user must have signed
in with an **email or Google** (a linked account of type `email` or `google_oauth`): a guest has neither, 403
`signInRequired`. The wallet must be one of the user's **embedded Solana wallets** (a linked `wallet` with `chain_type`
`solana` and `wallet_client_type` `privy`): else 403 `notYourWallet`. Privy's keys out of reach is not the token's
fault: 503 `identityUnavailable` (Retry-After 10), logged at WARN. Every send records its **player** (the token's
`sub`), and by what is recorded (pending and landed sends; checked before anything is read, and again where the send is
recorded):

- **one wallet per player**: a player whose sends went to another wallet is refused (409 `playerHasWallet`);
- **one player per wallet**: a wallet whose sends are another player's is refused (409 `walletTaken`), however long ago
  and whether or not a continue is due;
- a wallet funded before sends named their player (migration 10; its sends name none) is no one's: the player who now
  proves it is theirs (a guest who signed in keeps its embedded wallet) may continue it, and it is theirs from then on.

The identity is checked after the attempt bucket (below) and before the turn: every request counts against the
client's attempts, a forged or stale token included, so the verifier does at most that much work per client, and a slow
key fetch never holds up other players' turns.

**Which wallet may receive.** A canonical base58 address on the ed25519 curve (a keypair's: a burner, not a PDA), not the drip's
own, with no send to it in flight (409 `dripInProgress`; at most one pending send per wallet, enforced also by a partial
unique index). Then, by what is recorded (checked before anything is read, and again where the send is recorded):

- **first drip** (`kind: "first"`): no send to it ever landed. Only to a wallet holding under 0.005 SOL (it cannot pay
  fees yet; else 409 `walletFunded`, the drip is for new burners): 0.01 SOL and the stake.
- **continue** (`kind: "continue"`; user decision 7 Dec, "CONTINUE? every 6 h"): a wallet the drip funded that has
  **can no longer play**: it holds under 1 mUSDC (`CONTINUE_BELOW_COLLATERAL`) or under 0.005 SOL (its fee SOL can sit
  in its open tickets' outcome accounts, whose rent comes back only as each is collected), read at confirmed with the
  balances (else 409 `stillPlaying`), may have another stake, at most once every `PARALLAX_DRIP_CONTINUE_SECS` (default 21,600 s: 6 h) after
  its last landed send (429 `continueTooSoon`, Retry-After = the seconds until it is due; the time rule is checked from
  the record, before the balances). It also gets the 0.01 SOL only if it holds under 0.005 SOL; else the stake alone.
  So a player who lost everything is never locked out, and one wallet costs the pool at most a stake every 6 h.

There is no "dripped once ever" any more: `alreadyDripped` is gone (a funded wallet's answer is now a continue,
`stillPlaying` or `continueTooSoon`). `walletFunded` keeps its meaning for first drips only.

**Limits, all counted from the recorded sends** (`drips` table), so a restart forgets nothing; a send (first or
continue) counts while pending or landed, not once failed or expired:

- per client key (§8) at most `PARALLAX_DRIP_PER_CLIENT_PER_HOUR` (default 5) per sliding hour, and per IPv6 /48 at
  most `PARALLAX_DRIP_PER_SITE_PER_HOUR` (default 10) across its /64s (429 `clientLimit`);
- global caps on the **stakes** handed out: at most `PARALLAX_DRIP_HOURLY_STAKES` sends (default 40) over any sliding
  hour and `PARALLAX_DRIP_DAILY_STAKES` (default 160) over any 24 hours, each send one stake (503 `hourlyBudget` /
  `dailyBudget`, Retry-After = when the oldest counted send leaves the window). The lamport budgets below cannot be that
  cap: a continue to a wallet that can pay fees costs the drip wallet only the fee;
- global **lamport** budgets over any sliding hour (`PARALLAX_DRIP_HOURLY_LAMPORTS`, default 0.5 SOL ≈ 41 first drips at
  devnet's rent) and any 24 hours (`PARALLAX_DRIP_DAILY_LAMPORTS`, default 2 SOL ≈ 166), counted at each send's cost
  (same codes, Retry-After = when enough sends leave the window). A budget that is not a whole number of drips is never
  overrun;
- the **reserve**: the drip wallet's balance (read at confirmed), less the cost of every pending send and of this one
  (at its own cost),
  must stay ≥ `PARALLAX_DRIP_RESERVE_LAMPORTS` (default 0.1 SOL); else 503 `reserveLow`, logged at ERROR;
- the **pool**: its collateral (read with the balance, in the same request; no pool account holds nothing), less the
  stake of every pending send and of this one, must not go below zero; else 503 `poolLow`, logged at ERROR. The stake
  is never cut to what is left. For both, a send already in the balances (settled since the read, or pending and
  already executed) is subtracted twice, and a failed send's stake too, which only refuses sooner;
- before any of that, an in-memory bucket of 10 requests per client key (40 per IPv6 /48) per minute (429
  `tooManyAttempts`), so the balance reads cannot be amplified; at most 16 requests wait their turn (503 `busy`).

**Send, record, fate.** One request at a time (an in-process turn) checks the player rules and the limits, reads the
balances, and `prepare`s the transfer (`@parallax/chain` PreparedSends: built, signed, simulated, not sent). Then **one
SQLite transaction re-checks the player rules (one wallet per player, one player per wallet), the wallet's rule (in
flight, first or continue, and when), every limit, the reserve and the pool (against the balances read, counting the
sends pending or settled since that read) and records the send `pending`** (one record for both assets: its cost and
its stake, and its player) with its signature and its blockhash's last valid block height; only then is it broadcast. **One process serves a database's drip:** it holds an exclusive SQLite lock on
`<database>.drip-lock` for as long as it lives (the OS releases it when the process dies), and a second process (or a
second Drip) refuses to start (`DripLocked`), so no other writer can record sends the turn and the reserve do not see.
That lock is the one mechanism: within the process the re-check and the record run synchronously on its one
connection, so nothing interleaves with them. From then on only its **fate** (`PreparedSends.fate`) changes its state:
`landed` (confirmed or finalized success), `failed` (confirmed failure: only the fee was spent), `expired` (no status
and the **finalized** block height past the last valid one, read in that order, so it can never land). A processed-only
status, success or failure, stays pending (it may be on a dropped fork). The request waits up to 20 s for the
broadcast: confirmed → 200; failed or expired → 502 `dripFailed` (the wallet may ask again); still in flight or fate
unreadable → 202 `pending` with the signature. A **reconciler** asks the fate of every pending send at start and every
30 s. So a send broadcast just before a crash is found landed after the restart and counts; one recorded but never
broadcast expires (~1 min) and frees its wallet and budget; a wallet is never sent a second transfer while the first may
still land. The same transfer re-signed with an unchanged blockhash is the same transaction: if its signature is already
recorded (it failed or expired) the request is 503 `busy` and the next try gets a fresh blockhash.

The drip's RpcChain reads and confirms at `confirmed`; `fate` reads the block height at `finalized` whatever the
commitment, and both of its reads (height with its slot, then status) from one endpoint; a status answered from a view
older than the height's slot (a lagging node behind a load balancer) leaves the send pending, never expired.

`GET /v1/drip` says whether it is on, what it sends (`lamports`, `collateral` of `mint`), its `pool`, its `cost`, the
continue rule (`continueSecs`, `continueBelow`), its budgets and spend, and its **balances as last read**: the drip wallet's SOL and the pool's collateral with the time of
the read and the drips each still covers (`dripsLeft.sol` above the reserve, `dripsLeft.pool`, both less the sends that
may not show in them: the rule the refusals use). The route reads SQLite and memory only, never the chain: the balances
are read by each drip and by the reconciler every 30 s (one `getMultipleAccounts`, ≈ 2,900 credits a day), so a read
that keeps failing shows as an old `at`. null until the first read. The ops watchdog raises "Drip pool low" and "Drip
SOL low" from `dripsLeft`, and "Drip balances unread" from `at`.

Error bodies are `{error, code}`; `code` is one of `dripDisabled invalidWallet unidentifiedClient tooManyAttempts
signInRequired notYourWallet identityUnavailable playerHasWallet walletTaken busy dripInProgress continueTooSoon
stillPlaying clientLimit hourlyBudget dailyBudget walletFunded reserveLow poolLow dripFailed chainUnavailable`. A sent drip (200, or 202 pending) says its `kind` (`first` or `continue`) and the
`lamports` and `collateral` it sends.

## 8. Client identity and limits

The client is identified by an address derived **from the socket peer only** (`limits.ts`). X-Forwarded-For is read only
through peers in `PARALLAX_TRUSTED_PROXIES` (CIDRs; default none): from the peer, each trusted hop is replaced by the
rightmost unused entry (what that proxy appended), and the first untrusted address is the client. Entries left of it were
written by the client and are never read; an untrusted peer's X-Forwarded-For is ignored entirely; an entry that is not
a bare IP address stops the walk at the trusted hop that passed it (which then is the client: stricter, never looser).
The **key** limits count by is the IPv4 address, or the **IPv6 /64** (one subscriber's allocation, where an address per
request is free); IPv4-mapped IPv6 peers (what a dual-stack socket reports) are IPv4. The readings limit, the drip, the
initials (§4a) and the WebSocket connection cap all use this key. An IPv6 client is also counted by its **/48** (its
site, which often holds 65,536 /64s) under a wider cap, for the WebSocket connections (32), the drip
(`PARALLAX_DRIP_PER_SITE_PER_HOUR`, default 10 an hour; attempts 4 × the per-client rate) and the initials (4 × the
per-client rate), so rotating /64s does not multiply those limits. Rate buckets
(`RateLimit`) are kept in the order last touched and the ones idle a minute (full again) are dropped from the front on
each take: never a scan of every key.

## 9. Stats

`GET /v1/stats` (cached 15 s like the leaderboard): **markets** opened (`marketOpened` events), resolved yes/no
(`marketResolved`), trades, distinct traders and collateral volume (both directions, base units) from swap flows;
**per feed** (every feed with an account or a `feedRegistered` event, zeros included): rounds opened (`roundOpened`),
finalized and failed by reason (`roundFinalized` outcome), its markets' opened count, trades and volume; **per
verifier** (Verifier accounts): operator, status, stake, the account's settled-commit, agreement and slash figures, and
its `committed` / `commitRevealed` event counts. History comes from events (complete, closed accounts included);
current verifier figures from the accounts.

**Programs** (`programs`): each of our programs (oracle, adapter) as the last successful read found it, with how the
last read went (`readAt`, `ok`, `error`). The read is a job of its own (`readDeployments` in `@parallax/chain`), every
`PARALLAX_PROGRAMS_SECS` (300 s; deployments change rarely), after the reconcile and history in a poll, so its failure
never holds up the index: the last read is kept and served, the error is recorded and served with it and in
`/v1/health` (`programs`, reported but not part of readiness, since the index is fresh without it; the watch alerts on
it), and the next poll retries. Two `getMultipleAccounts`: the program and IDL metadata accounts, then the ProgramData
headers of the upgradeable-loader ones as a 45-byte data slice, never the binaries. Per program: its loader
(`upgradeable`; `closed`: its ProgramData closed; `missing`; another loader's, `v1`, `v2` or `v4`; `notProgram`), for
the upgradeable loader its upgrade authority (null once immutable) and deploy slot, and its IDL as published to the
Program Metadata Program (the canonical `idl` account `anchor idl init` writes) against the IDL this API was built
with, compared as parsed JSON: `matches`, `differs`, `missing`, or `unreadable` with its reason (not JSON held in the
account). Only a failed RPC read or a malformed upgradeable-loader account fails the read; a change of loader,
authority or IDL status is logged once, at WARN.

## 10. WS /v1/live

The indexer reports what each sync pass changed, once at its end (`changes.ts`): accounts whose bytes (and a pm-AMM
market's supplies and vault) changed, appeared or disappeared, and events and flows newly written. Topics:
`feed:{name}`, `round:{feed name}` (a round's account, commits or events; key: the round), `market:{address}` (the
adapter market, its pm-AMM account, flows or events; key: the market), `markets:{feed name}` (any market of the feed,
openings included). Messages say only which keys changed; clients refetch over REST, so the stream cannot disagree with
the routes. A phase change by time alone is not a change (deadlines are served).

Client → server `{"op":"subscribe"|"unsubscribe","topics":[...]}`; server → client `subscribed`, `changed {topic, keys}`,
`error`. Bounds (`live.ts`, defaults): 8 connections per client key, 32 per IPv6 /48 and 2000 in all, refused at the
upgrade (429 / 503);
a browser upgrade (one with Origin) only from the CORS origins (403); client messages ≤ 4 KiB (else closed 1009, also
Bun's `maxPayloadLength`), topics validated, ≤ 64 subscriptions per connection (beyond: an error, none added); the
server pings every 30 s and closes a connection that sent nothing, not even a pong, for 60 s (1001); a connection whose
unsent output exceeds 64 KiB, or whose message the socket dropped, is closed (1013): slow consumers are dropped, never
buffered without bound (Bun's `closeOnBackpressureLimit` as a backstop; Bun's own WS idle timeout is off).

## 11. Hardening

- **CORS** runs first, so refusals carry it, with `Retry-After` exposed. A read (GET, HEAD) is public, read-only and
  credential-free: any origin (`*`), never `Vary: Origin`, so a shared cache (Cloudflare ignores Vary) cannot give one
  site an answer made for another. A write and every preflight: only `PARALLAX_CORS_ORIGINS` (explicit
  `scheme://host[:port]` origins; `*` and anything else are refused at start), methods GET/POST, headers content-type and privy-id-token (the drip's identity token, §7).
- **No sniffing**: every answer carries `X-Content-Type-Options: nosniff` (`EVERY_ANSWER` in `src/app.ts`, set by the
  app's outermost middleware, so preflights, refusals and errors carry it, and by the server on its own WebSocket
  upgrade refusals): a browser takes a body as the type it is served as, never sniffs JSON into HTML.
- **Freshness** (`src/freshness.ts`): every answer carries Cache-Control. Specs and blobs, named by their hash, are
  immutable for a year; the OpenAPI document keeps 5 minutes; everything else (what the web app follows over `WS
  /v1/live`, wallets, the drip) and every answer but 200 is `no-store`: a refetch after "changed" must never be
  answered from a cache, and Cloudflare's Browser Cache TTL rewrites a cacheable `no-cache` into a 4 h browser
  max-age, while it passes `no-store` through. Cloudflare caches api.linecall.trade per one Cache Rule (Eligible for cache, Edge TTL "Use cache-control
  header if present, bypass cache if not"), so it keeps exactly what these headers allow.
- **Timeouts**: a request not answered in 30 s is 504 (the drip waits at most 20 s); Bun closes HTTP connections idle
  45 s (slow bodies included). Bun resets a connection whose handler outlasts its idle timeout (no late response; its
  idle timer ticks every 4 s), so the order drip wait < request timeout < idle timeout, with more than a tick of margin,
  is what makes a slow answer a 504; both the reset and the order are pinned by a test.
- **Limits**: bodies 64 KiB everywhere, checked before parsing; the one exception is the Reading post (512 KiB, which
  is also Bun's hard cap). Arrays in bodies are bounded by those sizes (and Readings by their own checks). URLs over
  2 KiB are 414; query values are validated (a repeated parameter is 400), list limits are capped (≤ 500 / 1000).
- **Errors** are JSON `{error, code?}` everywhere: unknown routes (404), Hono's own refusals (malformed JSON, the
  timeout), and 500s, which serve only "internal error" (the stack is logged). The shared answers (414, 500, 504) are
  documented on every route.
- **Liveness vs readiness**: `/v1/livez` never looks at the index; `/v1/health` is the readiness check (indexer lag,
  pass failures, halts). The drip's state is not readiness (a dry drip does not make the index unready).
