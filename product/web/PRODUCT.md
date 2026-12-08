# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

User-chosen: React, Tailwind CSS, shadcn or custom components, Privy for wallets (email sign-in and embedded Solana wallets; guest accounts dropped 8 Dec 2026). Delegated details (Claude's
recommendation, accepted by the user): Vite + React 19 SPA (no SSR need; web3.js v1 needs the Buffer polyfill order
that Vite handles), TanStack Router + Query, Tailwind v4, shadcn source on Base UI restyled into our own world,
`motion`, `@number-flow/react`. One Vite project, two entries: a landing page at the root domain and the app at
`app.<domain>`. Domain not bought yet (env placeholders until then). Browser testing uses the Playwright already in the
repo; no extra test dependency.

## Users

Primary: **players**. Crypto-native people who like fast, small bets and live action, dropping in for a round the way
someone walks up to an arcade cabinet: pick the camera, take a side, watch the minute play out, collect. Usually on a
phone or laptop, often in their own daytime (the live Tokyo feed runs 08:00-20:00 UTC, which is night in Tokyo and
morning-to-afternoon in the US and Europe).

Secondary: **hackathon judges** (Solana Perps and Prediction Markets, PREDICT pm-AMM bounty) arriving cold, who must
reach a confirmed trade in seconds and then find the proof that no person settled it.

## Product Purpose

Linecall turns a public live camera into a prediction market and lets anyone verify the count that settles it. The site
is where people play: watch the feed, trade YES/NO on "more than N vehicles cross the line in this minute", watch the
count run, get paid. Success: real players trading real (devnet) volume on pm-AMM, and a judge who understands the
trust story within one round.

## Positioning

Camera betting already exists (Rush Hour, BetCam), but the operator picks the camera, runs the counter and declares the
result. Linecall's result comes from staked verifiers who each count the same window, commit, reveal, and the program
takes the median. Anyone can rerun the pinned spec and get the same number. "Trust the house" becomes "rerun it
yourself". No other entry watches something.

## Operating Context

- The round: a market opens on a future 60-second window; trading closes the instant the window starts (pm-AMM
  liquidity winds down to expiry); the minute plays on the live video; three verifiers commit then reveal counts; the
  median resolves the market on-chain; winners claim.
- Rounds run every 15 minutes during operating hours, and the keeper opens a market on every round (7 Dec decision),
  30 min to 2 h ahead. A market needs history in its hour of day, so the first markets come the day after a feed starts.
- Feeds pause: a stream glitch or obstructed lens fails a round. Nothing is refunded: the market rolls to the feed's
  next operating window (15 min later), and after 12 failed windows in a row (a 3 h outage) it resolves NO.
- Wallet: Privy only. A visitor watches signed out; to play they sign in with their email (Privy's modal), which
  creates an embedded Solana wallet, and the API's drip funds it at once with play mUSDC and fee SOL. The drip funds
  only a signed-in player's own wallet, proved by their Privy identity token: one player, one wallet (decided 8 Dec
  2026, replacing silent guest accounts and "save progress", which confused players and let bots mint funded guests).

## Capabilities and Constraints

- Devnet only, play money (mock USDC, 6 decimals). Never imply real money or real-world winnings.
- One live feed: `tokyo-yasukuni` (YouTube `ErHJBXTmm2Q`, Kabukicho, Tokyo), counts vehicles crossing a line in 60 s
  windows every 15 min, operating 08:00-20:00 UTC. Jackson Town Square is not live and must not be shown as live.
- Video is the owner's embedded YouTube player; never rehosted.
- Data: the Linecall API (REST + `WS /v1/live` change notifications), or chain reads through `@parallax/chain` until hosted.
- Trading is pm-AMM swaps (2% fee, half to the market creator, which is our oracle program). Swap builder arrives
  from the ops session; compute ~530k.
- Disclosures the UI must not contradict: the view check proves which camera, not when; feeds can pause and void
  rounds; accuracy figures come only from the held-out score (pending).
- Undecided: whether bucket markets and feed registration ship in the web app this week.

## Brand Commitments

- Name: **Linecall** (chosen 7 Dec 2026, replacing Parallax; the repo, packages and programs keep `parallax`).
  Subtitle "Prediction markets on live street cameras"; tagline "Over the line or under. Make the call."; the
  two-lens mark; wordmark LINE·CALL two-tone caps, "Linecall" in sentences. Domain: linecall.trade (bought 7 Dec 2026 via Cloudflare; not wired to hosting yet).
  Usage and assets: BRAND.md.
- Personality the user chose: arcade / game-center energy aimed at players (degen, playful, loud), with sound on by
  default and a mute toggle.
- Anti-references the user named: generic crypto neon-on-black, online casino / Stake lobby chrome, cyberpunk Tokyo
  cliché (rain, magenta/cyan neon, glitch), SaaS dashboard card grids.

## Evidence on Hand

- Live devnet programs, one live feed, three verifiers, real rounds from Mon 7 Dec 2026.
- Per-round on-chain commits, reveals, median, and each verifier's signed Reading with every counted crossing.
- `/v1/stats` (markets, trades, traders, volume, per-verifier agreement) and `/v1/leaderboard` (profit from recorded
  trades only).
- No testimonials, users, accuracy figures or volume numbers exist yet: never fabricate them; show live numbers or
  labelled demo data only.

## Product Principles

1. **Play first, proof one tap away.** A cold visitor trades within seconds; the verification story is always reachable
   from the round they just played, never a wall in front of it.
2. **Show the count, don't assert it.** Every result links to the commits, reveals and crossings that produced it.
3. **Every state is a game state.** Between markets, off-hours, paused feeds and voided rounds are designed moments
   (attract mode, countdowns, a bet rolling to the next window), not error screens.
4. **Honest money.** Devnet money is labelled as devnet mUSDC (never "free play"); fees, odds and payouts are exact, never rounded in the
   house's favour or hidden.

## Accessibility & Inclusion

WCAG 2.2 AA. Sound is optional and never the only signal. Respect `prefers-reduced-motion` (celebrations and counters
degrade to static). YES/NO never distinguished by colour alone.
