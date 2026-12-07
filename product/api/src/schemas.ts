// The API's response schemas: the OpenAPI document is generated from these, and the tests parse every response with
// them. Objects are strict, so a field the schema does not document cannot be served.

import { z } from "@hono/zod-openapi";
import { INITIALS_PATTERN } from "@parallax/core";
import { EnvelopeSchema } from "./reading-version";

export const ErrorBody = z
  .strictObject({
    error: z.string().openapi({ description: "what went wrong, for people" }),
    code: z.string().optional().openapi({ description: "a stable name for the refusal, for programs (where defined)" }),
  })
  .openapi("Error");

const pubkey = z.string().openapi({ description: "base58 public key" });
const signature = z.string().openapi({ description: "base58 transaction signature" });
const hex32 = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .openapi({ description: "32 bytes, lowercase hex" });
const u64 = z.string().regex(/^\d+$/).openapi({ description: "unsigned integer as a decimal string" });
const unix = z.int().openapi({ description: "unix seconds" });
const initials = z
  .string()
  .regex(INITIALS_PATTERN)
  .nullable()
  .openapi({ description: "the wallet's arcade initials (POST /v1/names), null if it has none" });

export const Source = z
  .strictObject({
    platform: z.string(),
    id: z.string(),
    locator: z.string().openapi({ description: "platform:id", example: "youtube:ErHJBXTmm2Q" }),
  })
  .openapi("Source");

export const Tx = z
  .strictObject({ signature, slot: z.int(), at: unix.nullable() })
  .openapi("Tx", { description: "A finalized transaction" });

export const Feed = z
  .strictObject({
    name: z.string(),
    address: pubkey,
    tag: z.string(),
    status: z.enum(["active", "retired"]),
    rewarded: z.boolean(),
    creator: pubkey,
    registeredAt: unix,
    bond: u64,
    spec: z.strictObject({ hash: hex32, version: z.int(), uri: z.string() }),
    cadenceSecs: z.int(),
    offsetSecs: z.int(),
    hours: z
      .strictObject({
        mask: z.int().openapi({ description: "bit h set: windows starting in UTC hour h operate" }),
        utc: z.array(z.int()).openapi({ description: "the operating UTC hours, ascending" }),
      })
      .openapi({ description: "Operating hours: only windows in them get rounds, count, and are followed by markets" }),
    statsEpoch: z
      .int()
      .openapi({ description: "Increments when the spec or the hours change; stats below cover this epoch only" }),
    source: Source,
    sourceOperator: pubkey,
    sourceOperatorAppointer: pubkey,
    quorum: z.int(),
    tolerance: z.strictObject({ abs: z.int(), bps: z.int() }),
    roundsOpened: u64,
    cleanRounds: u64,
    failures: u64,
    histogram: z.array(z.strictObject({ hour: z.int(), samples: z.int(), failures: z.int(), mean: u64.nullable() })),
    nextWindowStart: unix.nullable().openapi({ description: "The next operating window after now" }),
  })
  .openapi("Feed");

export const Phase = z
  .enum(["open", "observing", "commit", "reveal", "settling", "final", "failed"])
  .openapi("Phase", { description: "From the round's deadlines and the chain clock (open: before its window)" });

export const Outcome = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("pending") }),
    z.strictObject({ kind: z.literal("final"), value: u64, evidenceRoot: hex32 }),
    z.strictObject({ kind: z.literal("failed"), reason: z.string() }),
  ])
  .openapi("Outcome");

export const RoundSummary = z
  .strictObject({
    address: pubkey,
    feed: pubkey,
    feedName: z.string().nullable(),
    windowStart: unix,
    specHash: hex32,
    source: Source,
    commitStart: unix,
    commitEnd: unix,
    revealEnd: unix,
    phase: Phase,
    outcome: Outcome,
    closed: z
      .boolean()
      .openapi({ description: "Its account was closed after retention; it is served from its events" }),
  })
  .openapi("RoundSummary");

export const CommitView = z
  .strictObject({
    verifier: pubkey,
    commitment: hex32,
    reveal: z.strictObject({ value: u64, evidenceRoot: hex32, status: z.string() }).nullable(),
    settlement: z
      .strictObject({ agreed: z.boolean(), reward: u64, slashed: u64, penalized: z.boolean(), tx: Tx })
      .nullable(),
    closed: z.boolean().openapi({ description: "Its account was closed; it is served from its events" }),
  })
  .openapi("Commit");

export const RoundDetail = RoundSummary.extend({
  account: z
    .strictObject({
      nextWindowStart: unix,
      specVersion: z.int(),
      statsEpoch: z.int(),
      quorum: z.int(),
      tolerance: z.strictObject({ abs: z.int(), bps: z.int() }),
      commitCount: z.int(),
      revealCount: z.int(),
      settledAt: unix,
      rewardPerAgreeing: u64,
    })
    .nullable()
    .openapi({ description: "Fields only the live Round account holds (null once closed)" }),
  commits: z.array(CommitView),
  transactions: z.strictObject({ opened: Tx.nullable(), finalized: Tx.nullable(), closed: Tx.nullable() }),
}).openapi("RoundDetail");

export const Market = z
  .strictObject({
    address: pubkey,
    pmAmmMarket: pubkey,
    feed: pubkey,
    feedName: z.string().nullable(),
    specHash: hex32,
    threshold: u64,
    windowStart: unix.openapi({ description: "The window the market follows now" }),
    attempts: z.int(),
    maxAttempts: z.int(),
    status: z.enum(["unresolved", "yes", "no"]),
    opened: z
      .strictObject({ marketId: u64, round: pubkey, windowStart: unix, initialPriceBps: z.int(), tx: Tx })
      .nullable()
      .openapi({ description: "From its marketOpened event" }),
    resolved: z
      .strictObject({ outcome: z.enum(["yes", "no"]), value: u64.nullable(), attempts: z.int(), tx: Tx })
      .nullable()
      .openapi({ description: "From its marketResolved event" }),
    pmAmm: z
      .strictObject({
        endTs: unix,
        resolved: z.boolean(),
        winningSide: z.int(),
        totalLpShares: u64,
        priceBps: z
          .int()
          .nullable()
          .openapi({ description: "The YES price now, as a swap would see it; null once it cannot trade" }),
      })
      .nullable()
      .openapi({ description: "The pm-AMM market account" }),
    trades: z.int().openapi({ description: "Swaps recorded" }),
    volume: u64.openapi({ description: "Collateral moved by swaps, fees included (base units, 6 decimals)" }),
  })
  .openapi("Market");

const i64 = z
  .string()
  .regex(/^-?\d+$/)
  .openapi({ description: "signed integer as a decimal string" });

export const SWAP_DIRECTION = z.enum(["usdcToYes", "usdcToNo", "yesToUsdc", "noToUsdc", "yesToNo", "noToYes"]);

export const Quote = z
  .strictObject({
    market: pubkey,
    direction: SWAP_DIRECTION,
    amountIn: u64,
    minOutput: u64,
    output: u64.openapi({ description: "What the curve pays (base units of the side bought), before an output fee" }),
    fee: u64.openapi({ description: "The 2% fee on the collateral leg (base units of collateral)" }),
    received: u64.openapi({ description: "What the trader receives" }),
    priceBeforeBps: z.int(),
    priceAfterBps: z.int(),
    priceImpactBps: z.int(),
    chainTime: unix.openapi({ description: "The chain time the quote is computed at (accrual included)" }),
  })
  .openapi("Quote", { description: "pm-AMM's own maths on the market's last reconciled state" });

export const Trade = z
  .strictObject({
    tx: Tx,
    trader: pubkey,
    initials: initials.openapi({ description: "the trader's arcade initials, null if it has none" }),
    house: z.boolean().openapi({ description: "The keeper's (house) wallet" }),
    direction: SWAP_DIRECTION,
    collateral: i64.openapi({ description: "the trader's collateral change, base units (negative: paid in)" }),
    yes: i64.openapi({ description: "the trader's YES change, base units" }),
    no: i64.openapi({ description: "the trader's NO change, base units" }),
  })
  .openapi("Trade", { description: "A pm-AMM swap on the market, as it moved the trader's own tokens" });

export const LeaderboardEntry = z
  .strictObject({
    rank: z.int(),
    wallet: pubkey,
    initials,
    profit: i64.openapi({ description: "realized + unrealized, collateral base units" }),
    realized: i64.openapi({ description: "over resolved markets" }),
    unrealized: i64.openapi({ description: "over open markets, at what exiting now would return" }),
    markets: z.int(),
  })
  .openapi("LeaderboardEntry");

export const Wallet = z
  .strictObject({
    wallet: pubkey,
    initials,
    house: z.boolean().openapi({ description: "Not ranked (the keeper's liquidity)" }),
    profit: i64,
    realized: i64,
    unrealized: i64,
    markets: z.array(
      z.strictObject({
        market: pubkey.nullable(),
        pmAmmMarket: pubkey,
        collateral: i64.openapi({ description: "net collateral from its recorded pm-AMM flows" }),
        yes: i64,
        no: i64,
        bought: z.strictObject({ yes: u64, no: u64 }).openapi({
          description:
            "outcome tokens acquired on each side (the sum of its flows that added tokens): the side it played, still " +
            "known once collecting has burned both sides",
        }),
        sold: z.strictObject({ yes: u64, no: u64 }).openapi({
          description:
            "outcome tokens disposed of before any payout on each side (swaps out and pair redemptions, never the " +
            "payout claim): a ticket cashed out, still known once the market has paid",
        }),
        lp: z
          .strictObject({ yes: u64, no: u64 })
          .nullable()
          .openapi({ description: "What its open liquidity position would release now" }),
        resolved: z.boolean(),
        profit: i64,
      }),
    ),
  })
  .openapi("Wallet");

export const Eligibility = z
  .strictObject({
    feed: z.string(),
    windowStart: unix,
    threshold: u64,
    eligible: z.boolean(),
    refusal: z
      .string()
      .nullable()
      .openapi({ description: "The oracle's error an open_market would fail with (check_eligible), or null" }),
    probabilityBps: z.int().nullable().openapi({ description: "P(value > threshold) from the hour's history" }),
    openingPriceBps: z.int().openapi({ description: "The YES price a market would open at" }),
  })
  .openapi("Eligibility", {
    description: "oracle::odds, mirrored in @parallax/chain and pinned by the oracle's vectors",
  });

export const StoredReading = z
  .strictObject({
    kind: z.enum(["revealed", "observation"]).openapi({
      description: "revealed: what the verifier revealed on chain; observation: published without a commit",
    }),
    receivedAt: unix,
    envelope: EnvelopeSchema,
  })
  .openapi("StoredReading");

export const Observation = StoredReading.extend({ round: pubkey }).openapi("Observation", {
  description: "A verifier's signed, uncommitted reading (a failure it abstained on): why a round may lack a quorum",
});

export const Health = z
  .strictObject({
    ok: z.boolean(),
    now: unix,
    reconcile: z.strictObject({ at: unix.nullable(), ok: z.boolean(), error: z.string().nullable() }),
    history: z.strictObject({ at: unix.nullable(), ok: z.boolean(), error: z.string().nullable() }),
    programs: z.strictObject({ at: unix.nullable(), ok: z.boolean(), error: z.string().nullable() }).openapi({
      description:
        "the read of our programs' deployments (GET /v1/stats `programs`): reported, not part of `ok` (the index " +
        "stays fresh without it)",
    }),
    halts: z.array(z.strictObject({ address: pubkey, signature, error: z.string() })),
  })
  .openapi("Health");

export const NameClaim = z
  .strictObject({
    wallet: z.string().max(64).openapi({ description: "the wallet's base58 address, which signs" }),
    initials: z.string().max(8).openapi({ description: "three of A-Z and 0-9", example: "ACE" }),
    at: unix.openapi({ description: "when it was signed (unix s): within 300 s of the API's clock, after any stored" }),
    signature: z
      .string()
      .max(128)
      .openapi({
        description:
          "base58 ed25519 by `wallet` over the UTF-8 bytes of " +
          "`Parallax initials\\nwallet: <wallet>\\ninitials: <initials>\\nat: <at>` (@parallax/core initialsMessage)",
      }),
  })
  .openapi("NameClaim");

export const StoredName = z
  .strictObject({ wallet: pubkey, initials: z.string().regex(INITIALS_PATTERN), at: unix })
  .openapi("StoredName", { description: "The wallet's initials as now stored" });

export const DripRequest = z
  .strictObject({ wallet: z.string().max(64).openapi({ description: "the burner wallet's base58 address" }) })
  .openapi("DripRequest");

export const DripResult = z
  .strictObject({
    signature,
    kind: z.enum(["first", "continue"]).openapi({
      description: "first: a new wallet's first drip; continue: another stake for a funded wallet that lost its stake",
    }),
    lamports: z
      .int()
      .openapi({ description: "the SOL sent (fee money; 0 on a continue to a wallet that can still pay fees)" }),
    collateral: u64.openapi({ description: "the collateral sent (mUSDC base units, 6 decimals: the play stake)" }),
    status: z.enum(["confirmed", "pending"]).openapi({
      description:
        "confirmed: the transfer (SOL and collateral, one transaction) is confirmed; pending: broadcast, not yet " +
        "settled (watch the signature)",
    }),
  })
  .openapi("DripResult");

const budget = z.strictObject({ budget: z.int(), spent: z.int() });
export const DripStatus = z
  .union([
    z.strictObject({
      enabled: z.literal(true),
      wallet: pubkey,
      lamports: z.int().openapi({ description: "the SOL one drip sends" }),
      collateral: u64.openapi({ description: "the collateral one drip sends (base units of `mint`)" }),
      mint: pubkey.openapi({ description: "the collateral's mint (mUSDC, 6 decimals)" }),
      pool: pubkey.openapi({
        description: "the drip wallet's collateral account, which every drip's collateral is from",
      }),
      cost: z.int().openapi({
        description:
          "lamports one drip costs the drip wallet at most (the SOL sent, the rent of the player's collateral " +
          "account, the fee); each send is recorded, and counted by the budgets and the reserve, at what it costs",
      }),
      continueSecs: z.int().openapi({ description: "a funded wallet may continue this long after its last send" }),
      continueBelow: u64.openapi({ description: "a funded wallet holding less collateral than this may continue" }),
      perClientPerHour: z.int(),
      hourly: budget,
      daily: budget,
      balances: z
        .strictObject({
          at: unix.openapi({ description: "local time of the read" }),
          lamports: z.int().openapi({ description: "the drip wallet's SOL" }),
          collateral: u64.openapi({ description: "the pool's collateral" }),
          dripsLeft: z
            .strictObject({
              sol: z.int().openapi({ description: "drips the SOL above the reserve still pays for" }),
              pool: z.int().openapi({ description: "drips the pool still covers" }),
            })
            .openapi({ description: "from these balances, less the sends that may not show in them yet" }),
        })
        .nullable()
        .openapi({
          description:
            "the drip wallet's balances as last read (by a drip or every 30 s), never read on request; null until " +
            "the first read",
        }),
    }),
    z.strictObject({ enabled: z.literal(false) }),
  ])
  .openapi("DripStatus");

const count = z.int().min(0);
export const Stats = z
  .strictObject({
    computedAt: unix.openapi({ description: "local time the figures were computed (cached up to 15 s)" }),
    markets: z
      .strictObject({
        opened: count,
        resolvedYes: count,
        resolvedNo: count,
        trades: count,
        traders: count.openapi({ description: "distinct wallets that swapped" }),
        volume: u64.openapi({ description: "collateral swapped, both ways, base units" }),
      })
      .openapi({ description: "every market of ours, from its events and the pm-AMM flows" }),
    feeds: z.array(
      z.strictObject({
        address: pubkey,
        name: z.string().nullable(),
        rounds: z.strictObject({
          opened: count,
          finalized: count.openapi({ description: "settled Final" }),
          failed: count.openapi({ description: "settled Failed, whatever the reason" }),
          failedBy: z.record(z.string(), count).openapi({ description: "failed rounds by reason" }),
        }),
        markets: z.strictObject({ opened: count, trades: count, volume: u64 }),
      }),
    ),
    verifiers: z.array(
      z.strictObject({
        address: pubkey,
        operator: pubkey,
        status: z.string(),
        stake: u64,
        commits: count.openapi({ description: "commits recorded (events)" }),
        reveals: count.openapi({ description: "reveals recorded (events)" }),
        roundsServed: u64.openapi({ description: "settled commits (the Verifier account)" }),
        agreements: u64,
        slashes: u64,
        slashed: u64,
      }),
    ),
    programs: z
      .strictObject({
        readAt: unix.nullable().openapi({
          description: "local time of the read the programs below are from (null: none yet); re-read every few minutes",
        }),
        ok: z.boolean().openapi({ description: "whether the last read attempted succeeded (false before the first)" }),
        error: z.string().nullable().openapi({ description: "why the last read failed (null if it did not)" }),
        programs: z.array(
          z.strictObject({
            name: z.string().openapi({ description: "its IDL's name: oracle, or pmamm (the pm-AMM adapter)" }),
            id: pubkey,
            loader: z.enum(["upgradeable", "closed", "missing", "v1", "v2", "v4", "notProgram"]).openapi({
              description:
                "how it is deployed: by the upgradeable loader (ours are), an upgradeable program since closed, no " +
                "account at its id, another loader's program (v1 and v2 are immutable; a v4 program's authority " +
                "is not read), or an account that is not a program",
            }),
            upgradeAuthority: pubkey.nullable().openapi({
              description:
                "upgradeable only: the key that may replace the program's code; null: nobody (immutable), or not " +
                "upgradeable-loader",
            }),
            deploySlot: z
              .int()
              .nullable()
              .openapi({ description: "upgradeable only: the slot it was last deployed or upgraded at" }),
            idl: z.strictObject({
              status: z.enum(["matches", "differs", "missing", "unreadable"]).openapi({
                description:
                  "the IDL it published to the Program Metadata Program (what explorers decode its transactions " +
                  "with), against the IDL this API was built with: the same JSON document, a different one, none " +
                  "published, or not JSON held in the account",
              }),
              metadataAddress: pubkey.openapi({ description: 'its canonical IDL account (seed "idl")' }),
              reason: z.string().nullable().openapi({ description: "why it is unreadable (null otherwise)" }),
            }),
          }),
        ),
      })
      .openapi({ description: "our programs' deployments, as the last successful read found them" }),
  })
  .openapi("Stats");
