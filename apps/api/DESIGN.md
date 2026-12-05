# Parallax API: design (lane B, slice B1)

Replaces the API whose review failed on 4 Dec (index poisoning by bundled transactions, order-dependent backfill,
unbounded drip spend, a fakeable leaderboard, request-driven RPC, no liveness route). Architecture §12 ("API/indexer",
"Leaderboard", "Drip", "Events via emit_cpi") decides the rules; this note says how the code meets them.

## 1. Sources of truth

| What | Source | Stored as |
|---|---|---|
| Current state: feeds, rounds, commits, adapter markets, pm-AMM market state | **accounts**, read at `finalized` by a periodic reconcile (getProgramAccounts / getMultipleAccounts) | `*_accounts` tables: the raw account bytes, replaced wholesale each reconcile (a closed account disappears) |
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
  oldest first, `getTransaction` at `finalized`. A transaction's rows and the cursor move in one SQLite transaction.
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
  transaction per address that lists it. Polling long-resolved markets less often (still eventually complete) is B2.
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
5. The **trader** is the instruction's `signer`, whoever owns the token accounts: tokens it sends to someone else's
   account are its trade followed by a gift, which earns the recipient nothing.

Why not the transaction's pre/post token balances: they are per transaction. With two swaps of one trader, or a
swap plus a side transfer into the trader's account, in one transaction, they cannot be split per instruction (the old
leaderboard counted a bundled 15 USDC transfer as trading profit; the old indexer refused multi-market transactions,
which let anyone poison it). The subtree's own token instructions are exact per instruction. (This follows the evidence
rather than the brief's wording, which asked for balance deltas.)

## 4. Leaderboard (defined here; served in a later slice)

Per wallet W and our market M, from W's `pm_flows` on M only: `c` = net collateral, `y` = net YES, `n` = net NO.
`V(o) = c + y·[o = YES] + n·[o = NO]`.

- **Resolved M** (pm-AMM `resolved`, winning side w): profit = `V(w)` if `y >= 0` and `n >= 0`, else
  `min(V(YES), V(NO))`. A negative token net means W disposed of tokens the ledger never saw it acquire (received by
  transfer, or from a pm-AMM path we do not record); they are valued at the outcome that makes them worth most, so
  selling or redeeming gifted tokens can never show a gain.
- **Unresolved M:** if `y, n >= 0`, `c` + what selling y YES and n NO into the pool now would return (pm-AMM's own
  maths on the current pool state, computed server-side; not the marginal price, which a trader's own last trade
  moves in its favour); else `min(V(YES), V(NO))`.
- **Liquidity positions:** `deposit_liquidity` is a collateral outflow, shares are valued 0 until withdrawn or claimed
  (conservative: never inflates). Valuing open LP shares is part of the leaderboard slice. Configured house wallets
  (the keeper) are not ranked.
- Profit(W) = Σ over markets. Realized vs unrealized are reported separately (resolved vs unresolved markets).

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
pm-AMM flows, transactions, cursors, halts. Recomputed per request: phases (from the reconcile's chain time), feed
schedule (next operating window), market aggregates, leaderboard.

## 6. HTTP / WS surface

Done in B1 (all GET, from SQLite only, OpenAPI 3.1 at `/v1/openapi.json`):

| Endpoint | Serves |
|---|---|
| `GET /v1/feeds`, `GET /v1/feeds/{name}` | Feed accounts: spec (hash, version, uri), cadence/offset, **operating hours** (mask and hours), **stats epoch**, **source** locator and source operator, quorum/tolerance, counters, hour histogram (samples, failures, mean), next operating window |
| `GET /v1/feeds/{name}/rounds?before&limit` | round timeline: live Round accounts, plus rounds closed after retention from their events |
| `GET /v1/rounds/{address}` | phase, outcome, deadlines, source, commits (accounts, else events), transactions |
| `GET /v1/markets?feed&status`, `GET /v1/markets/{address}` | adapter Market accounts, `marketOpened` (opening price, id, round), pm-AMM state (resolved, winning side, end), trade count and volume from flows |
| `GET /v1/livez` | liveness: the process serves (for load balancers) |
| `GET /v1/health` | readiness: last reconcile and history poll ages, halts (503 when stale or halted) |

Later slices:

| Endpoint | Slice | Notes |
|---|---|---|
| quotes on `GET /v1/markets/{address}` | B2 | price, buy/sell quotes from the pm-AMM pool state with pm-AMM's maths, server-side; needs the maths mirrored in `@parallax/chain` with vectors |
| `GET /v1/leaderboard`, `GET /v1/wallets/{address}` | B2 | §4 |
| `GET /v1/feeds/{name}/eligibility` | B2 | needs `oracle::odds` mirrored in `@parallax/chain` |
| `POST /v1/rounds/{address}/readings`, `GET .../readings` | B3 | `SignedReading` verified with `@parallax/core` against the Verifier's operator; revealed readings checked against the reveal; **verifier failure observations** (signed, uncommitted Readings with non-footage statuses) at `GET /v1/rounds/{address}/observations` and per feed; body limit, size and count caps |
| `GET /v1/specs/{hash}`, `GET /v1/blobs/{sha256}` | B3 | exact canonical bytes |
| `POST /v1/drip` | B4 | global hourly/daily budget, trusted proxies by peer CIDR, IPv6 per /64, CORS to the app origin, signature persisted before broadcast and reconciled |
| `GET /v1/stats` | B4 | |
| `WS /v1/live` | B4 | topics `round:{feed}`, `market:{address}`; notifications only, clients refetch |

A global request body limit (64 KiB, 413) is in place from B1; per-route limits come with the POST routes.
