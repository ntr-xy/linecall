# Parallax API: design (lane B, slices B1-B3)

Replaces the API whose review failed on 4 Dec (index poisoning by bundled transactions, order-dependent backfill,
unbounded drip spend, a fakeable leaderboard, request-driven RPC, no liveness route). Architecture §12 ("API/indexer",
"Leaderboard", "Drip", "Events via emit_cpi") decides the rules; this note says how the code meets them.

## 1. Sources of truth

| What | Source | Stored as |
|---|---|---|
| Current state: feeds, rounds, commits, verifiers, adapter markets, our pm-AMM markets with their mints' supplies and vault, liquidity positions | **accounts**, read at `finalized` by a periodic reconcile (getProgramAccounts / getMultipleAccounts) | `*_accounts` tables: the raw account bytes, replaced wholesale each reconcile (a closed account disappears); liquidity positions per market when due (§2 cost) |
| History of our programs (oracle, adapter) | **CPI events** (`emit_cpi!`) decoded by `@parallax/chain`'s `transactionEvents` | `events`, keyed `(signature, position)` |
| Trades and every other pm-AMM token flow on our markets | **pm-AMM instructions** on our markets, attributed per instruction (§3) | `pm_flows`, keyed `(signature, instruction, inner)` |

No log is parsed anywhere. Nothing derived from an event is ever used as current state while the account exists; an
event is history only (a round closed after retention is served from its `roundOpened`/`roundFinalized` events).
Request handlers read SQLite only: no request ever reaches the RPC (the old API's per-request snapshot reads were an
amplifier).

## 2. Ingestion: order-independent and idempotent

- **Addresses followed:** the oracle program, the adapter program, and every pm-AMM market that is ours. A pm-AMM
  market is ours iff an adapter `Market` account names it (accounts) or a `marketOpened` event names it (history);
  only the adapter can create those. When a market becomes known its history is read from the beginning.
- **Per address:** `getSignaturesForAddress` at `finalized`, paged back to the address's cursor, then each transaction
  oldest first, `getTransaction` at `finalized` (JSON encoding, which keeps inner instructions' stack heights), both
  through `@parallax/chain`'s `ChainHistory` (`RpcChain`; `LiteSvmChain` in tests). A transaction's rows and the cursor move in one SQLite transaction.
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
  reported by `/v1/health` (503). The next poll retries it. Other addresses continue. A halt is never skipped
  silently: skipping an event of ours would make history wrong.
- **Cost:** one `getSignaturesForAddress` per followed address per poll, plus one `getTransaction` per new
  transaction per address that lists it, and one liquidity-position scan per market. A **resolved** market's history
  and positions are read at most every `PARALLAX_SETTLED_POLL_SECS` (default 600 s; its state then changes only by
  claims and redemptions, which do not change anyone's profit); still read, so history stays complete.
- **Finalized only:** history, cursors and account reads are at `finalized`, so nothing rolls back under the index.

## 3. Per-instruction attribution

**Our programs' events:** `EventLocation.instruction` is the top-level instruction whose inner instructions hold the
event. Events are history keyed by `(signature, position)`; no event is interpreted in the context of another
transaction's events (no "round must already be indexed" projection: that coupling was the old poisoning and
order-dependence).

**pm-AMM (upstream, no events):** for every executed instruction of the pm-AMM program, top-level or invoked by CPI:

1. Decode it with pm-AMM's vendored IDL. Its accounts are named by their IDL position. If its `market` account is not
   ours, it is ignored. If it does not decode, or one of our markets appears in it other than as its `market`, and
   any account is one of our markets: halt (cannot attribute).
2. `swap`, `redeem_pair`, `claim_winnings`, `deposit_liquidity`, `withdraw_liquidity`, `claim_lp_residuals` have
   flows. Any other pm-AMM instruction on our market is ignored if its own subtree (step 3) moves no tokens (`accrue`,
   `resolve_market`, `initialize_market`, and the permissionless `suggest_l_zero`: halting on those would let anyone
   stop the index), and halts if it does (the ledger would be incomplete).
3. Its **own subtree** is the inner instructions it invoked: for a top-level instruction, every inner instruction
   recorded under its index; for one invoked by CPI at stack height h, the inner instructions after it with stack
   height > h, up to the first with height <= h (no stack height recorded: halt). Instructions outside the subtree
   (other swaps, transfers, other programs) never count.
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
accounts, attributed to its signer, enter the ledger. A collateral transfer (in the same transaction or not), SOL from
the drip, or a mint of collateral is not a pm-AMM flow and never counts. Tokens received by transfer only ever lower
the recipient's figure (rule above). What remains possible, and is disclosed: value moved between wallets one person
controls *through the pool* (one loses, the other gains, both through recorded trades); with free devnet collateral
this cannot be prevented by any accounting.

## 5. Storage

SQLite (`bun:sqlite`, WAL), kept from the old API: one process is the only writer, the data is small (hundreds of
rounds per day), and there is nothing to operate. Migrations are versioned in code; a newer database is refused.
Amounts are stored as decimal TEXT and summed as `bigint` in TypeScript (no `Number` rounding, no refusal of large
values, which an attacker could trigger). Stored: account bytes (current state), events (JSON of the decoded event),
pm-AMM flows, transactions, cursors, halts, readings. Recomputed per request: phases (from the reconcile's chain
time), feed schedule (next operating window), market aggregates, quotes, eligibility, the leaderboard (cached 15 s).

## 5a. Readings and failure observations

`POST /v1/rounds/{address}/readings` takes a verifier's signed Reading envelope. Accepted iff: the signature verifies
(`@parallax/core`); the reading is of the round (spec hash, window) and follows that spec (`checkReading`); its
`operator` is the Verifier account's operator (reconciled); the reconciled state is past the round's commit phase (so
every commit is in it, and publishing cannot help anyone commit); and either the verifier committed and revealed and
the reading reveals exactly that (`revealed`), or it did not commit and is approved (`observation`: the signed,
uncommitted failure reading of a verifier that abstained under the commit policy, §12; it explains a NoQuorum on
chain). A commit not yet revealed (or not yet indexed) is 409 with `Retry-After`; never revealed, 409. Stored once
per (round, verifier) as the exact canonical JSON (same envelope again: 200; a different one: 409). Requests never
reach the chain: everything is checked against the index. Limits: 512 KiB body (64 KiB elsewhere), checked before
parsing; 30 posts per client address per minute (`PARALLAX_READINGS_PER_MIN`), checked before parsing or verifying.
`GET /v1/rounds/{address}/readings?kind`, `GET /v1/feeds/{name}/observations?before&limit` serve them.

The Reading version lives in one module (`reading-version.ts`): v1 on this branch; v2 (which adds the stream's source,
checked against the Round's) changes that file only.

Specs and blobs (`GET /v1/specs/{hash}`, `GET /v1/blobs/{sha256}`) serve the exact bytes from `PARALLAX_SPECS_DIR`,
only when they hash to their name, as immutable.

## 6. HTTP / WS surface

Done (OpenAPI 3.1 at `/v1/openapi.json`; every route reads SQLite only):

| Endpoint | Serves |
|---|---|
| `GET /v1/feeds`, `GET /v1/feeds/{name}` | Feed accounts: spec (hash, version, uri), cadence/offset, **operating hours** (mask and hours), **stats epoch**, **source** locator and source operator, quorum/tolerance, counters, hour histogram (samples, failures, mean), next operating window |
| `GET /v1/feeds/{name}/eligibility?threshold&windowStart` | §4 |
| `GET /v1/feeds/{name}/rounds?before&limit` | round timeline: live Round accounts, plus rounds closed after retention from their events |
| `GET /v1/rounds/{address}` | phase, outcome, deadlines, source, commits (accounts, else events), transactions |
| `GET /v1/markets?feed&status`, `GET /v1/markets/{address}` | adapter Market accounts, `marketOpened` (opening price, id, round), pm-AMM state (resolved, winning side, end, price now), trade count and volume from flows |
| `GET /v1/markets/{address}/quote?direction&amount&minOutput` | §4 |
| `GET /v1/leaderboard?limit`, `GET /v1/wallets/{address}` | §4 |
| `POST/GET /v1/rounds/{address}/readings`, `GET /v1/feeds/{name}/observations` | §5a |
| `GET /v1/specs/{hash}`, `GET /v1/blobs/{sha256}` | §5a |
| `GET /v1/livez` | liveness: the process serves (for load balancers) |
| `GET /v1/health` | readiness: last reconcile and history poll ages, halts (503 when stale or halted) |

B4:

| Endpoint | Notes |
|---|---|
| `POST /v1/drip` | 0.01 SOL; global hourly/daily budget, trusted proxies by peer CIDR, IPv6 per /64, CORS to the app origin, signature persisted before broadcast and reconciled; claims close emptied token accounts |
| `GET /v1/stats` | |
| `WS /v1/live` | topics `round:{feed}`, `market:{address}`; notifications only, clients refetch |
| hardening | client address by peer CIDR (`limits.ts`), request timeouts, response caching headers |
