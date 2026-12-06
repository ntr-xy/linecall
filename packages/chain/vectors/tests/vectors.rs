//! Writes the vectors `@parallax/chain` is checked against (`packages/chain/test/vectors.json`), from the programs'
//! own Rust: program ids and the `oracle::state` and `pmamm` PDA helpers and seeds, account and event structs
//! serialized by Anchor (with every field's bytes, so the client's IDL offsets are checked against Rust's layout),
//! `Round::outcome`, `Round::phase` and `Feed` semantics, and the schedule rules (`oracle::schedule`,
//! `oracle::state::missing_round`). Nothing here is a hand-written expectation: every expected value is computed by the
//! programs' code. It also writes the constants the client takes as they are, never retyped
//! (`packages/chain/src/constants.json`). The tests fail if a committed file differs from what the Rust code produces
//! now; `BLESS=1 cargo test -p chain-vectors` rewrites them.
//!
//! Expected values use the JSON form the TS tests compare against: field names in Anchor's camelCase, public keys in
//! base58, u64/i64/u128 as decimal strings, u8/u16/u32 as numbers, byte arrays as lowercase hex, unit enums by their
//! camelCase variant name, `None` as null, a source locator as `{ platform, id }` (its JSON form in
//! `parallax_core::source`).

use anchor_lang::event::EVENT_IX_TAG_LE;
use anchor_lang::prelude::Pubkey;
use anchor_lang::{AccountSerialize, AnchorSerialize, Event, Space};
use oracle::constants::{
    MAX_FEED_NAME, MAX_FEED_TAG, MAX_SPEC_URI, MIN_ROUND_RETENTION_SECS, OPEN_HORIZON_SECS, SECONDS_PER_DAY,
    SECONDS_PER_HOUR,
};
use oracle::events::{
    FeedHoursSet, FeedRegistered, FeedSourceOperatorSet, FeedSourceUpdated, FeedSpecUpdated, FeedStatsEpochStarted,
    RoundOpened, RoundSourceSynced,
};
use oracle::schedule::{is_operating, operating_window_at_or_after, ALL_HOURS};
use oracle::state::*;
use parallax_core::source::SourceLocator;
use serde_json::{json, Value};

const PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../test/vectors.json");
/// What `oracle::odds::FeedPricing` says of feeds' windows (eligibility, history probability, opening price).
const ODDS_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../test/odds-vectors.json");
/// Constants the client uses as they are (not checked against a copy): `@parallax/chain` reads them from this file.
const CONSTANTS_PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/constants.json");

/// 2026-12-05T09:00:00Z.
const T0: i64 = 1_796_461_200;
const HOUR: i64 = SECONDS_PER_HOUR;
const DAY: i64 = SECONDS_PER_DAY;

fn pk(n: u8) -> Pubkey {
    Pubkey::new_from_array([n; 32])
}

fn b58(p: &Pubkey) -> Value {
    json!(p.to_string())
}

fn hex32(b: &[u8; 32]) -> Value {
    json!(hex::encode(b))
}

fn bytes<T: AccountSerialize>(account: &T) -> Vec<u8> {
    let mut out = Vec::new();
    account.try_serialize(&mut out).unwrap();
    out
}

/// The account's bytes as the chain holds them: serialized, then zeros up to the allocated `space`.
fn allocated<T: AccountSerialize>(account: &T, space: usize) -> Value {
    let mut out = bytes(account);
    assert!(out.len() <= space);
    out.resize(space, 0);
    json!(hex::encode(out))
}

fn borsh<T: AnchorSerialize>(value: &T) -> Vec<u8> {
    let mut out = Vec::new();
    value.serialize(&mut out).unwrap();
    out
}

/// A valid locator's binary parts.
fn locator(text: &str) -> SourceLocatorParts {
    SourceLocator::parse(text).unwrap().into()
}

/// The JSON form of stored parts (only valid ones are stored).
fn source_json(parts: &SourceLocatorParts) -> Value {
    let locator = SourceLocator::from_parts(parts.platform, parts.id_len, parts.id).expect("a valid locator");
    json!({ "platform": locator.platform().name(), "id": core::str::from_utf8(locator.id_bytes()).unwrap() })
}

fn mask(hours: &[u32]) -> u32 {
    hours.iter().fold(0, |m, h| m | 1 << h)
}

const TOKYO: &str = "youtube:ErHJBXTmm2Q";
const JACKSON: &str = "youtube:3MUS7A8OTXo";
/// Every character class of a YouTube id.
const PUNCTUATED: &str = "youtube:a-b_c-D_e-9";

// ---------------------------------------------------------------------------------------------------------------------
// PDAs and program ids

fn pdas() -> Value {
    let mint = pk(7);
    let feeds = ["tokyo-yasukuni", "a", "x".repeat(32).leak() as &str];
    let mut oracle_cases = vec![
        json!({ "kind": "config", "address": b58(&config_address()) }),
        json!({ "kind": "pool", "address": b58(&pool_address()) }),
        json!({ "kind": "stakeVault", "mint": b58(&mint), "address": b58(&stake_vault_address(&mint)) }),
        json!({ "kind": "rewardVault", "mint": b58(&mint), "address": b58(&reward_vault_address(&mint)) }),
        json!({ "kind": "treasury", "mint": b58(&mint), "address": b58(&treasury_address(&mint)) }),
    ];
    for name in feeds {
        oracle_cases.push(json!({ "kind": "feed", "name": name, "address": b58(&feed_address(name)) }));
    }
    for authority in [pk(1), pk(200)] {
        oracle_cases.push(
            json!({ "kind": "verifier", "authority": b58(&authority), "address": b58(&verifier_address(&authority)) }),
        );
    }
    let feed = feed_address("tokyo-yasukuni");
    // Window starts: the devnet era, zero, negative and extreme values (the seed is the i64's LE bytes).
    for window_start in [T0, 0, -600, i64::MAX, i64::MIN] {
        let round = round_address(&feed, window_start);
        oracle_cases.push(json!({
            "kind": "round", "feed": b58(&feed), "windowStart": window_start.to_string(), "address": b58(&round),
        }));
        let verifier = verifier_address(&pk(1));
        oracle_cases.push(json!({
            "kind": "commit", "round": b58(&round), "verifier": b58(&verifier),
            "address": b58(&commit_address(&round, &verifier)),
        }));
    }

    // The adapter's PDAs from its own seeds and id (its constraints use these seeds; it has no address helpers).
    let pm_amm_market = pk(9);
    let pmamm_authority = Pubkey::find_program_address(&[pmamm::AUTHORITY_SEED], &pmamm::ID).0;
    let market = Pubkey::find_program_address(&[pmamm::MARKET_SEED, pm_amm_market.as_ref()], &pmamm::ID).0;
    json!({
        "oracleProgram": b58(&oracle::ID),
        "pmammProgram": b58(&pmamm::ID),
        "pmAmmProgram": b58(&pmamm::pm_amm::ID),
        "collateralMint": b58(&pmamm::COLLATERAL_MINT),
        "tokenMetadataProgram": b58(&pmamm::TOKEN_METADATA_PROGRAM),
        // Anchor's `["__event_authority"]` PDA of each program (`#[event_cpi]`), as the programs derive it.
        "oracleEventAuthority": b58(&oracle::EVENT_AUTHORITY_AND_BUMP.0),
        "pmammEventAuthority": b58(&pmamm::EVENT_AUTHORITY_AND_BUMP.0),
        "oracle": oracle_cases,
        "pmamm": [
            { "kind": "authority", "address": b58(&pmamm_authority) },
            { "kind": "market", "pmAmmMarket": b58(&pm_amm_market), "address": b58(&market) },
        ],
    })
}

// ---------------------------------------------------------------------------------------------------------------------
// Accounts

fn tolerance_json(t: &Tolerance) -> Value {
    json!({ "abs": t.abs, "bps": t.bps })
}

fn fail_reason_name(r: FailReason) -> &'static str {
    match r {
        FailReason::NoQuorum => "noQuorum",
        FailReason::MajorityNotOk => "majorityNotOk",
        FailReason::EvidenceDisagreement => "evidenceDisagreement",
        FailReason::ValueSpread => "valueSpread",
        FailReason::ValueOutOfRange => "valueOutOfRange",
        FailReason::NotOpened => "notOpened",
    }
}

fn outcome_json(o: &Outcome) -> Value {
    match o {
        Outcome::Pending => json!({ "kind": "pending" }),
        Outcome::Final { value, evidence_root } => {
            json!({ "kind": "final", "value": value.to_string(), "evidenceRoot": hex32(evidence_root) })
        }
        Outcome::Failed { reason } => json!({ "kind": "failed", "reason": fail_reason_name(*reason) }),
    }
}

fn phase_name(p: Phase) -> &'static str {
    match p {
        Phase::Open => "open",
        Phase::Observing => "observing",
        Phase::Commit => "commit",
        Phase::Reveal => "reveal",
        Phase::Settling => "settling",
        Phase::Final => "final",
        Phase::Failed => "failed",
    }
}

fn round_json(r: &Round) -> Value {
    json!({
        "feed": b58(&r.feed),
        "windowStart": r.window_start.to_string(),
        "nextWindowStart": r.next_window_start.to_string(),
        "specHash": hex32(&r.spec_hash),
        "specVersion": r.spec_version,
        "quorum": r.quorum,
        "tolerance": tolerance_json(&r.tolerance),
        "slashAmount": r.slash_amount.to_string(),
        "roundRetentionSecs": r.round_retention_secs,
        "commitStart": r.commit_start.to_string(),
        "commitEnd": r.commit_end.to_string(),
        "revealEnd": r.reveal_end.to_string(),
        "commitCount": r.commit_count,
        "revealCount": r.reveal_count,
        "settledCount": r.settled_count,
        "payer": b58(&r.payer),
        "bump": r.bump,
        "settledAt": r.settled_at.to_string(),
        "rewardPerAgreeing": r.reward_per_agreeing.to_string(),
        "result": {
            "tag": r.result.tag,
            "value": r.result.value.to_string(),
            "evidenceRoot": hex32(&r.result.evidence_root),
            "reason": r.result.reason,
        },
        "source": source_json(&r.source),
        "statsEpoch": r.stats_epoch,
    })
}

fn base_round() -> Round {
    Round {
        feed: feed_address("tokyo-yasukuni"),
        window_start: T0,
        next_window_start: T0 + 600,
        spec_hash: [0xb7; 32],
        spec_version: 3,
        quorum: 2,
        tolerance: Tolerance { abs: 2, bps: 300 },
        slash_amount: 5_000_000,
        round_retention_secs: 86_400,
        commit_start: T0 + 90,
        commit_end: T0 + 570,
        reveal_end: T0 + 690,
        commit_count: 3,
        reveal_count: 2,
        settled_count: 1,
        payer: pk(3),
        bump: 254,
        settled_at: 0,
        reward_per_agreeing: 0,
        result: OutcomeRecord::default(),
        source: locator(TOKYO),
        stats_epoch: 4,
    }
}

fn round_case(name: &str, round: &Round, outcome: Value, phases: Vec<Value>) -> Value {
    assert_eq!(bytes(round).len(), 8 + Round::INIT_SPACE, "Round is fixed-width");
    json!({
        "account": "round",
        "case": name,
        "hex": hex::encode(bytes(round)),
        "expected": round_json(round),
        "outcome": outcome,
        "phases": phases,
        "retainedUntil": round.retained_until().unwrap().to_string(),
    })
}

fn rounds() -> Vec<Value> {
    let base = base_round();
    let mut outcomes = vec![
        ("pending", Outcome::Pending),
        // u64::MAX checks that values are never squeezed through a double.
        ("final", Outcome::Final { value: u64::MAX, evidence_root: [0x5a; 32] }),
    ];
    for reason in FailReason::ALL {
        outcomes.push((fail_reason_name(reason), Outcome::Failed { reason }));
    }
    let mut cases = Vec::new();
    for (name, outcome) in outcomes {
        let settled = outcome != Outcome::Pending;
        let round = Round {
            result: outcome.into(),
            settled_at: if settled { T0 + 700 } else { 0 },
            reward_per_agreeing: if matches!(outcome, Outcome::Final { .. }) { 123_456 } else { 0 },
            ..base
        };
        // The phase at each boundary and either side of it.
        let times = [
            base.window_start - 1,
            base.window_start,
            base.commit_start - 1,
            base.commit_start,
            base.commit_end - 1,
            base.commit_end,
            base.reveal_end - 1,
            base.reveal_end,
        ];
        let phases: Vec<Value> = times
            .iter()
            .map(|&now| json!({ "now": now.to_string(), "phase": phase_name(round.phase(now).unwrap()) }))
            .collect();
        cases.push(round_case(name, &round, outcome_json(&round.outcome().unwrap()), phases));
    }
    // Bytes this program never writes: an unknown tag and an unknown fail reason. `outcome()` refuses both.
    for (name, record) in [
        ("unknown tag", OutcomeRecord { tag: 3, ..Default::default() }),
        ("unknown reason", OutcomeRecord { tag: OutcomeRecord::FAILED, reason: 6, ..Default::default() }),
    ] {
        let round = Round { result: record, ..base };
        assert!(round.outcome().is_err());
        cases.push(round_case(name, &round, Value::Null, vec![]));
    }
    // Snapshotted under a retention shorter than the minimum (an older config): kept the minimum regardless.
    let short = Round {
        round_retention_secs: 3_600,
        result: Outcome::Failed { reason: FailReason::NoQuorum }.into(),
        settled_at: T0 + 700,
        ..base
    };
    cases.push(round_case("short retention", &short, outcome_json(&short.outcome().unwrap()), vec![]));
    // Synced to a new stream (`sync_round_source`), with an id using every character class.
    let synced = Round { source: locator(PUNCTUATED), ..base };
    cases.push(round_case("punctuated source", &synced, outcome_json(&synced.outcome().unwrap()), vec![]));
    cases
}

/// Account bytes carrying a source locator the program never stores (it stores only checked ones): the client
/// refuses to decode them, as `SourceLocator::from_parts` refuses the parts.
fn refused_accounts() -> Vec<Value> {
    let mut id = [0u8; 32];
    id[..11].copy_from_slice(b"ErHJBXTmm2Q");
    let mut padded = id;
    padded[20] = b'x';
    let mut bad_char = id;
    bad_char[3] = b'.';
    let mut short = id;
    short[10] = 0;
    let cases = [
        ("unknown platform", SourceLocatorParts { platform: 2, id_len: 11, id }),
        ("short id", SourceLocatorParts { platform: 1, id_len: 10, id: short }),
        ("bytes after the id", SourceLocatorParts { platform: 1, id_len: 11, id: padded }),
        ("id character", SourceLocatorParts { platform: 1, id_len: 11, id: bad_char }),
        ("id_len above the field", SourceLocatorParts { platform: 1, id_len: 33, id }),
    ];
    let mut out = Vec::new();
    for (name, source) in cases {
        assert!(SourceLocator::from_parts(source.platform, source.id_len, source.id).is_err(), "{name}");
        let round = Round { source, ..base_round() };
        out.push(json!({ "account": "round", "case": name, "hex": hex::encode(bytes(&round)) }));
        let feed = Feed { source, ..tokyo_feed() };
        out.push(json!({ "account": "feed", "case": name, "hex": allocated(&feed, 8 + Feed::INIT_SPACE) }));
    }
    out
}

fn tokyo_feed() -> Feed {
    let mut histogram = [HourStats::default(); 24];
    for (h, s) in histogram.iter_mut().enumerate() {
        let h = h as u64;
        *s = HourStats {
            samples: h as u32 * 3,
            failures: h as u32,
            sum: h * 1_000 + 7,
            // Above 2^64: u128 must survive decoding.
            sum_sq: (h as u128) << 70 | 5,
        };
    }
    let mut tag = [0u8; 8];
    tag[..8].copy_from_slice(b"yasukuni");
    Feed {
        creator: pk(4),
        registered_at: 1_796_400_000,
        bond: 10_000_000,
        status: FeedStatus::Active,
        rewarded: true,
        spec_hash: [0xb7; 32],
        spec_version: 2,
        cadence_secs: 600,
        offset_secs: 120,
        quorum: 2,
        tolerance: Tolerance { abs: 2, bps: 300 },
        rounds_opened: 42,
        clean_rounds: 30,
        failures: 12,
        histogram,
        tag,
        tag_len: 8,
        bump: 251,
        source: locator(TOKYO),
        source_operator: pk(10),
        source_operator_appointer: pk(5),
        // 08:00–17:59 UTC.
        hours: (8..18).fold(0, |m, h| m | 1 << h),
        stats_epoch: 3,
        name: "tokyo-yasukuni".into(),
        spec_uri: "specs/b779fb27.json".into(),
    }
}

fn feed_case() -> Value {
    let feed = tokyo_feed();
    let histogram = feed.histogram;
    let aligned: Vec<Value> = [T0, T0 + 119, T0 + 120, T0 + 121, -1, 0, -480]
        .iter()
        .map(|&t| json!({ "t": t.to_string(), "aligned": feed.is_aligned(t) }))
        .collect();
    json!({
        "account": "feed",
        "case": "tokyo",
        // Allocated at its full space, as on chain: the decoder reads the fields and ignores the zeros after them.
        "hex": allocated(&feed, 8 + Feed::INIT_SPACE),
        "expected": {
            "creator": b58(&feed.creator),
            "registeredAt": feed.registered_at.to_string(),
            "bond": feed.bond.to_string(),
            "status": "active",
            "rewarded": feed.rewarded,
            "specHash": hex32(&feed.spec_hash),
            "specVersion": feed.spec_version,
            "cadenceSecs": feed.cadence_secs,
            "offsetSecs": feed.offset_secs,
            "quorum": feed.quorum,
            "tolerance": tolerance_json(&feed.tolerance),
            "roundsOpened": feed.rounds_opened.to_string(),
            "cleanRounds": feed.clean_rounds.to_string(),
            "failures": feed.failures.to_string(),
            "histogram": histogram.iter().map(|s| json!({
                "samples": s.samples, "failures": s.failures, "sum": s.sum.to_string(), "sumSq": s.sum_sq.to_string(),
            })).collect::<Vec<_>>(),
            "tag": json!(hex::encode(feed.tag)),
            "tagLen": feed.tag_len,
            "bump": feed.bump,
            "source": source_json(&feed.source),
            "sourceOperator": b58(&feed.source_operator),
            "sourceOperatorAppointer": b58(&feed.source_operator_appointer),
            "hours": feed.hours,
            "statsEpoch": feed.stats_epoch,
            "name": feed.name,
            "specUri": feed.spec_uri,
        },
        "tagText": feed.tag(),
        "aligned": aligned,
        // HourStats::mean of every hour (hour 0 has no samples).
        "hourMeans": histogram.iter().map(|s| s.mean().map(|m| m.to_string())).collect::<Vec<_>>(),
    })
}

fn config_case() -> Value {
    let params = ConfigParams {
        min_stake: 50_000_000,
        feed_bond: 10_000_000,
        slash_amount: 5_000_000,
        quorum: 2,
        tolerance: Tolerance { abs: 2, bps: 300 },
        phases: PhaseDurations { observe_secs: 90, commit_secs: 480, reveal_secs: 120 },
        round_retention_secs: 86_400,
        max_open_lead_secs: 7_200,
        allocation_bps: 1_000,
    };
    let config = Config {
        authority: pk(5),
        mint: pk(7),
        params,
        bump: 255,
        stake_vault_bump: 254,
        reward_vault_bump: 253,
        treasury_bump: 252,
        pending_authority: Some(pk(6)),
    };
    json!({
        "account": "config",
        "case": "devnet params",
        "hex": hex::encode(bytes(&config)),
        "expected": {
            "authority": b58(&config.authority),
            "mint": b58(&config.mint),
            "params": {
                "minStake": params.min_stake.to_string(),
                "feedBond": params.feed_bond.to_string(),
                "slashAmount": params.slash_amount.to_string(),
                "quorum": params.quorum,
                "tolerance": tolerance_json(&params.tolerance),
                "phases": { "observeSecs": 90, "commitSecs": 480, "revealSecs": 120 },
                "roundRetentionSecs": params.round_retention_secs,
                "maxOpenLeadSecs": params.max_open_lead_secs,
                "allocationBps": params.allocation_bps,
            },
            "bump": 255,
            "stakeVaultBump": 254,
            "rewardVaultBump": 253,
            "treasuryBump": 252,
            "pendingAuthority": b58(&pk(6)),
        },
    })
}

fn verifier_cases() -> Vec<Value> {
    [(VerifierStatus::Pending, "pending"), (VerifierStatus::Approved, "approved"), (VerifierStatus::Revoked, "revoked")]
        .into_iter()
        .map(|(status, name)| {
            let v = Verifier {
                authority: pk(1),
                operator: pk(2),
                status,
                stake: 65_000_000,
                exposure: 15_000_000,
                open_commits: 3,
                rounds_served: 1_000,
                agreements: 990,
                slashes: 2,
                slashed: 10_000_000,
                pending_rewards: 77,
                claimed: u64::MAX,
                bump: 250,
            };
            json!({
                "account": "verifier",
                "case": name,
                "hex": hex::encode(bytes(&v)),
                "expected": {
                    "authority": b58(&v.authority),
                    "operator": b58(&v.operator),
                    "status": name,
                    "stake": v.stake.to_string(),
                    "exposure": v.exposure.to_string(),
                    "openCommits": v.open_commits,
                    "roundsServed": v.rounds_served.to_string(),
                    "agreements": v.agreements.to_string(),
                    "slashes": v.slashes.to_string(),
                    "slashed": v.slashed.to_string(),
                    "pendingRewards": v.pending_rewards.to_string(),
                    "claimed": v.claimed.to_string(),
                    "bump": v.bump,
                },
            })
        })
        .collect()
}

fn commit_cases() -> Vec<Value> {
    let revealed = Revealed { value: 57, evidence_root: [0x0c; 32], status: 0 };
    [("unrevealed", None), ("revealed", Some(revealed))]
        .into_iter()
        .map(|(name, reveal)| {
            let c = Commit { round: pk(8), verifier: pk(1), payer: pk(2), commitment: [0xcc; 32], bump: 249, reveal };
            json!({
                "account": "commit",
                "case": name,
                "hex": hex::encode(bytes(&c)),
                "expected": {
                    "round": b58(&c.round),
                    "verifier": b58(&c.verifier),
                    "payer": b58(&c.payer),
                    "commitment": hex32(&c.commitment),
                    "bump": c.bump,
                    "reveal": reveal.map(|r| json!({
                        "value": r.value.to_string(), "evidenceRoot": hex32(&r.evidence_root), "status": r.status,
                    })),
                },
            })
        })
        .collect()
}

fn pool_case() -> Value {
    let pool = RewardPool { allocated: 1_234, claimed: 5_678, bump: 248 };
    json!({
        "account": "rewardPool",
        "case": "some",
        "hex": hex::encode(bytes(&pool)),
        "expected": { "allocated": "1234", "claimed": "5678", "bump": 248 },
    })
}

fn market_cases() -> Vec<Value> {
    [
        (pmamm::MarketStatus::Unresolved, "unresolved"),
        (pmamm::MarketStatus::Yes, "yes"),
        (pmamm::MarketStatus::No, "no"),
    ]
    .into_iter()
    .map(|(status, name)| {
        let m = pmamm::Market {
            pm_amm_market: pk(9),
            feed: feed_address("tokyo-yasukuni"),
            threshold: 35,
            spec_hash: [0xb7; 32],
            window_start: T0,
            attempts: 2,
            max_attempts: pmamm::MAX_ATTEMPTS,
            status,
            bump: 247,
        };
        json!({
            "account": "market",
            "case": name,
            "hex": hex::encode(bytes(&m)),
            "expected": {
                "pmAmmMarket": b58(&m.pm_amm_market),
                "feed": b58(&m.feed),
                "threshold": m.threshold.to_string(),
                "specHash": hex32(&m.spec_hash),
                "windowStart": m.window_start.to_string(),
                "attempts": m.attempts,
                "maxAttempts": m.max_attempts,
                "status": name,
                "bump": m.bump,
            },
        })
    })
    .collect()
}

// ---------------------------------------------------------------------------------------------------------------------
// Layouts: each field's own bytes, in order, at the offset Anchor serializes it to

/// `fields` are `(camelCase name, the field's Borsh bytes)` in declaration order; they must make up the account's
/// bytes after its discriminator exactly, which pins the list (no field missing, none out of order).
fn layout(account: &[u8], space: usize, fields: &[(&str, Vec<u8>)]) -> Value {
    let concatenated: Vec<u8> = fields.iter().flat_map(|(_, b)| b.iter().copied()).collect();
    assert_eq!(account[8..], concatenated[..], "the fields make up the account");
    let mut offset = 8;
    let fields: Vec<Value> = fields
        .iter()
        .map(|(name, b)| {
            let field = json!({ "name": name, "offset": offset, "hex": hex::encode(b) });
            offset += b.len();
            field
        })
        .collect();
    json!({ "space": space, "hex": hex::encode(account), "fields": fields })
}

/// Every Round field filled with its own byte (as in the oracle's `round_layout_is_fixed`).
fn round_layout() -> Value {
    let r = Round {
        feed: Pubkey::new_from_array([1; 32]),
        window_start: 0x0202_0202_0202_0202,
        next_window_start: 0x0303_0303_0303_0303,
        spec_hash: [4; 32],
        spec_version: 0x0505_0505,
        quorum: 6,
        tolerance: Tolerance { abs: 0x0707_0707, bps: 0x0808 },
        slash_amount: 0x0909_0909_0909_0909,
        round_retention_secs: 0x0a0a_0a0a,
        commit_start: 0x0b0b_0b0b_0b0b_0b0b,
        commit_end: 0x0c0c_0c0c_0c0c_0c0c,
        reveal_end: 0x0d0d_0d0d_0d0d_0d0d,
        commit_count: 0x0e0e,
        reveal_count: 0x0f0f,
        settled_count: 0x1010,
        payer: Pubkey::new_from_array([0x11; 32]),
        bump: 0x12,
        settled_at: 0x1313_1313_1313_1313,
        reward_per_agreeing: 0x1414_1414_1414_1414,
        result: OutcomeRecord { tag: 0x15, value: 0x1616_1616_1616_1616, evidence_root: [0x17; 32], reason: 0x18 },
        source: SourceLocatorParts { platform: 0x19, id_len: 0x1a, id: [0x1b; 32] },
        stats_epoch: 0x1c1c_1c1c,
    };
    let account = bytes(&r);
    assert_eq!(account.len(), 8 + Round::INIT_SPACE);
    layout(
        &account,
        8 + Round::INIT_SPACE,
        &[
            ("feed", borsh(&r.feed)),
            ("windowStart", borsh(&r.window_start)),
            ("nextWindowStart", borsh(&r.next_window_start)),
            ("specHash", borsh(&r.spec_hash)),
            ("specVersion", borsh(&r.spec_version)),
            ("quorum", borsh(&r.quorum)),
            ("tolerance", borsh(&r.tolerance)),
            ("slashAmount", borsh(&r.slash_amount)),
            ("roundRetentionSecs", borsh(&r.round_retention_secs)),
            ("commitStart", borsh(&r.commit_start)),
            ("commitEnd", borsh(&r.commit_end)),
            ("revealEnd", borsh(&r.reveal_end)),
            ("commitCount", borsh(&r.commit_count)),
            ("revealCount", borsh(&r.reveal_count)),
            ("settledCount", borsh(&r.settled_count)),
            ("payer", borsh(&r.payer)),
            ("bump", borsh(&r.bump)),
            ("settledAt", borsh(&r.settled_at)),
            ("rewardPerAgreeing", borsh(&r.reward_per_agreeing)),
            ("result", borsh(&r.result)),
            ("source", borsh(&r.source)),
            ("statsEpoch", borsh(&r.stats_epoch)),
        ],
    )
}

/// Every Feed field with its own bytes (as in the oracle's Feed layout test), strings last.
fn feed_layout() -> Value {
    let mut histogram = [HourStats::default(); 24];
    for (h, s) in histogram.iter_mut().enumerate() {
        *s = HourStats { samples: 0x40 + h as u32, failures: 0x60 + h as u32, sum: 0x80 + h as u64, sum_sq: 0xa0 };
    }
    let f = Feed {
        creator: Pubkey::new_from_array([1; 32]),
        registered_at: 0x0202_0202_0202_0202,
        bond: 0x0303_0303_0303_0303,
        status: FeedStatus::Retired,
        rewarded: true,
        spec_hash: [6; 32],
        spec_version: 0x0707_0707,
        cadence_secs: 0x0808_0808,
        offset_secs: 0x0909_0909,
        quorum: 0x0a,
        tolerance: Tolerance { abs: 0x0b0b_0b0b, bps: 0x0c0c },
        rounds_opened: 0x0d0d_0d0d_0d0d_0d0d,
        clean_rounds: 0x0e0e_0e0e_0e0e_0e0e,
        failures: 0x0f0f_0f0f_0f0f_0f0f,
        histogram,
        tag: [0x11; 8],
        tag_len: 0x12,
        bump: 0x30,
        source: SourceLocatorParts { platform: 0x31, id_len: 0x32, id: [0x33; 32] },
        source_operator: Pubkey::new_from_array([0x34; 32]),
        source_operator_appointer: Pubkey::new_from_array([0x35; 32]),
        hours: 0x3639_3a3b,
        stats_epoch: 0x3c3d_3e3f,
        name: "n".into(),
        spec_uri: "u".into(),
    };
    let account = bytes(&f);
    layout(
        &account,
        8 + Feed::INIT_SPACE,
        &[
            ("creator", borsh(&f.creator)),
            ("registeredAt", borsh(&f.registered_at)),
            ("bond", borsh(&f.bond)),
            ("status", borsh(&f.status)),
            ("rewarded", borsh(&f.rewarded)),
            ("specHash", borsh(&f.spec_hash)),
            ("specVersion", borsh(&f.spec_version)),
            ("cadenceSecs", borsh(&f.cadence_secs)),
            ("offsetSecs", borsh(&f.offset_secs)),
            ("quorum", borsh(&f.quorum)),
            ("tolerance", borsh(&f.tolerance)),
            ("roundsOpened", borsh(&f.rounds_opened)),
            ("cleanRounds", borsh(&f.clean_rounds)),
            ("failures", borsh(&f.failures)),
            ("histogram", borsh(&f.histogram)),
            ("tag", borsh(&f.tag)),
            ("tagLen", borsh(&f.tag_len)),
            ("bump", borsh(&f.bump)),
            ("source", borsh(&f.source)),
            ("sourceOperator", borsh(&f.source_operator)),
            ("sourceOperatorAppointer", borsh(&f.source_operator_appointer)),
            ("hours", borsh(&f.hours)),
            ("statsEpoch", borsh(&f.stats_epoch)),
            ("name", borsh(&f.name)),
            ("specUri", borsh(&f.spec_uri)),
        ],
    )
}

// ---------------------------------------------------------------------------------------------------------------------
// Events: the data of the self-CPI `emit_cpi!` makes for each, Anchor's event tag (`EVENT_IX_TAG_LE`) then
// `Event::data` (discriminator, then Borsh), for the oracle's and the adapter's events

fn event_case<E: Event>(program: &str, name: &str, event: &E, expected: Value) -> Value {
    let data = [EVENT_IX_TAG_LE, &event.data()].concat();
    json!({ "program": program, "name": name, "hex": hex::encode(data), "expected": expected })
}

fn registered_json(registered: &FeedRegistered) -> Value {
    json!({
        "feed": b58(&registered.feed),
        "creator": b58(&registered.creator),
        "name": registered.name,
        "tag": registered.tag,
        "specHash": hex32(&registered.spec_hash),
        "specUri": registered.spec_uri,
        "cadenceSecs": registered.cadence_secs,
        "offsetSecs": registered.offset_secs,
        "bond": registered.bond.to_string(),
        "source": source_json(&registered.source),
        "sourceOperator": b58(&registered.source_operator),
        "hours": registered.hours,
    })
}

fn events() -> Vec<Value> {
    let feed = feed_address("tokyo-yasukuni");
    let round = round_address(&feed, T0);
    let registered = FeedRegistered {
        feed,
        creator: pk(4),
        name: "tokyo-yasukuni".into(),
        tag: "yasukuni".into(),
        spec_hash: [0xb7; 32],
        spec_uri: "specs/b779fb27.json".into(),
        cadence_secs: 900,
        offset_secs: 300,
        bond: 10_000_000,
        source: locator(TOKYO),
        source_operator: pk(10),
        hours: mask(&[22, 23, 0, 1]),
    };
    let opened = RoundOpened {
        round,
        feed,
        window_start: T0,
        spec_hash: [0xb7; 32],
        commit_start: T0 + 90,
        commit_end: T0 + 570,
        reveal_end: T0 + 690,
        source: locator(PUNCTUATED),
    };
    let operator = FeedSourceOperatorSet { feed, previous: pk(4), operator: pk(10), appointer: pk(5) };
    let updated = FeedSourceUpdated { feed, previous: locator(TOKYO), source: locator(JACKSON) };
    let synced = RoundSourceSynced { round, feed, previous: locator(TOKYO), source: locator(JACKSON) };
    let hours = FeedHoursSet { feed, previous: ALL_HOURS, hours: mask(&[8, 9, 10]) };
    let epoch = FeedStatsEpochStarted { feed, stats_epoch: 7 };
    vec![
        event_case("oracle", "feedRegistered", &registered, registered_json(&registered)),
        event_case(
            "oracle",
            "roundOpened",
            &opened,
            json!({
                "round": b58(&opened.round),
                "feed": b58(&opened.feed),
                "windowStart": opened.window_start.to_string(),
                "specHash": hex32(&opened.spec_hash),
                "commitStart": opened.commit_start.to_string(),
                "commitEnd": opened.commit_end.to_string(),
                "revealEnd": opened.reveal_end.to_string(),
                "source": source_json(&opened.source),
            }),
        ),
        event_case(
            "oracle",
            "feedSourceOperatorSet",
            &operator,
            json!({
                "feed": b58(&operator.feed),
                "previous": b58(&operator.previous),
                "operator": b58(&operator.operator),
                "appointer": b58(&operator.appointer),
            }),
        ),
        event_case(
            "oracle",
            "feedSourceUpdated",
            &updated,
            json!({
                "feed": b58(&updated.feed),
                "previous": source_json(&updated.previous),
                "source": source_json(&updated.source),
            }),
        ),
        event_case(
            "oracle",
            "roundSourceSynced",
            &synced,
            json!({
                "round": b58(&synced.round),
                "feed": b58(&synced.feed),
                "previous": source_json(&synced.previous),
                "source": source_json(&synced.source),
            }),
        ),
        event_case(
            "oracle",
            "feedHoursSet",
            &hours,
            json!({ "feed": b58(&hours.feed), "previous": hours.previous, "hours": hours.hours }),
        ),
        event_case(
            "oracle",
            "feedStatsEpochStarted",
            &epoch,
            json!({ "feed": b58(&epoch.feed), "statsEpoch": epoch.stats_epoch }),
        ),
    ]
}

/// The largest encoding of every event whose size depends on the oracle's caps: each string at its cap
/// (`oracle::constants`), every other field fixed-size. The client re-encodes each event it decodes with Anchor's types
/// coder, whose buffer is bounded; these are the events that must still fit it.
fn largest_events() -> Vec<Value> {
    let name = "n".repeat(MAX_FEED_NAME);
    let feed = feed_address(&name);
    let spec_uri = "u".repeat(MAX_SPEC_URI);
    let registered = FeedRegistered {
        feed,
        creator: pk(4),
        name,
        tag: "t".repeat(MAX_FEED_TAG),
        spec_hash: [0xb7; 32],
        spec_uri: spec_uri.clone(),
        cadence_secs: u32::MAX,
        offset_secs: u32::MAX,
        bond: u64::MAX,
        source: locator(PUNCTUATED),
        source_operator: pk(10),
        hours: ALL_HOURS,
    };
    let spec = FeedSpecUpdated { feed, spec_hash: [0xb8; 32], spec_version: u32::MAX, spec_uri };
    vec![
        event_case("oracle", "feedRegistered", &registered, registered_json(&registered)),
        event_case(
            "oracle",
            "feedSpecUpdated",
            &spec,
            json!({
                "feed": b58(&spec.feed),
                "specHash": hex32(&spec.spec_hash),
                "specVersion": spec.spec_version,
                "specUri": spec.spec_uri,
            }),
        ),
    ]
}

fn adapter_events() -> Vec<Value> {
    let feed = feed_address("tokyo-yasukuni");
    let opened = pmamm::MarketOpened {
        market: pk(11),
        pm_amm_market: pk(9),
        market_id: u64::MAX - 3,
        feed,
        round: round_address(&feed, T0),
        window_start: T0,
        threshold: 45,
        max_attempts: pmamm::MAX_ATTEMPTS,
        initial_price_bps: 4_321,
        rent_paid: 9_876_543,
    };
    let rolled = |failure, name: Value| {
        let e = pmamm::MarketRolled {
            market: pk(11),
            failed_window_start: T0,
            failure,
            window_start: T0 + DAY,
            attempts: 2,
        };
        let expected = json!({
            "market": b58(&e.market),
            "failedWindowStart": e.failed_window_start.to_string(),
            "failure": name,
            "windowStart": e.window_start.to_string(),
            "attempts": e.attempts,
        });
        event_case("pmamm", "marketRolled", &e, expected)
    };
    let resolved = |value: Option<u64>, outcome, name: &str| {
        let e = pmamm::MarketResolved {
            market: pk(11),
            pm_amm_market: pk(9),
            window_start: T0,
            attempts: 1,
            outcome,
            value,
        };
        let expected = json!({
            "market": b58(&e.market),
            "pmAmmMarket": b58(&e.pm_amm_market),
            "windowStart": e.window_start.to_string(),
            "attempts": e.attempts,
            "outcome": name,
            "value": value.map(|v| v.to_string()),
        });
        event_case("pmamm", "marketResolved", &e, expected)
    };
    let swept = pmamm::FeesSwept { fee_account: pk(12), destination: reward_vault_address(&pk(7)), amount: 1_500_000 };
    vec![
        event_case(
            "pmamm",
            "marketOpened",
            &opened,
            json!({
                "market": b58(&opened.market),
                "pmAmmMarket": b58(&opened.pm_amm_market),
                "marketId": opened.market_id.to_string(),
                "feed": b58(&opened.feed),
                "round": b58(&opened.round),
                "windowStart": opened.window_start.to_string(),
                "threshold": opened.threshold.to_string(),
                "maxAttempts": opened.max_attempts,
                "initialPriceBps": opened.initial_price_bps,
                "rentPaid": opened.rent_paid.to_string(),
            }),
        ),
        rolled(pmamm::WindowFailure::NeverOpened, json!("neverOpened")),
        rolled(
            pmamm::WindowFailure::Round { reason: FailReason::ValueSpread },
            json!({ "round": { "reason": fail_reason_name(FailReason::ValueSpread) } }),
        ),
        resolved(Some(57), pmamm::MarketStatus::Yes, "yes"),
        resolved(None, pmamm::MarketStatus::No, "no"),
        event_case(
            "pmamm",
            "feesSwept",
            &swept,
            json!({
                "feeAccount": b58(&swept.fee_account),
                "destination": b58(&swept.destination),
                "amount": swept.amount.to_string(),
            }),
        ),
    ]
}

// ---------------------------------------------------------------------------------------------------------------------
// The schedule: `oracle::schedule` and `oracle::state::{hour_of_day, window_creatable, missing_round}`

fn hours_of_day() -> Value {
    [0i64, 3_599, 3_600, 86_399, 86_400, -1, -3_600, -3_601, -DAY, T0, i64::MIN, i64::MAX]
        .iter()
        .map(|&t| json!({ "t": t.to_string(), "hour": hour_of_day(t) }))
        .collect()
}

/// Masks: every hour, single hours at both ends of the day and in it, one spanning midnight (23 → 0), a working day,
/// scattered hours.
fn masks() -> Vec<u32> {
    vec![
        ALL_HOURS,
        mask(&[0]),
        mask(&[9]),
        mask(&[23]),
        mask(&[23, 0]),
        (8..18).fold(0, |m, h| m | 1 << h),
        mask(&[5, 6, 7, 20]),
    ]
}

fn operating() -> Value {
    let times = [
        i64::MIN,
        -DAY - 1,
        -HOUR - 1,
        -HOUR,
        -1,
        0,
        HOUR - 1,
        HOUR,
        23 * HOUR - 1,
        23 * HOUR,
        DAY - 1,
        DAY,
        T0 - 1,
        T0,
        T0 + HOUR - 1,
        T0 + HOUR,
        i64::MAX,
    ];
    // Plus no hours, and bits above hour 23 (which `is_operating` ignores).
    let mut all = masks();
    all.extend([0, u32::MAX, ALL_HOURS | 1 << 24]);
    let mut cases = Vec::new();
    for &hours in &all {
        for &t in &times {
            cases.push(json!({ "hours": hours, "t": t.to_string(), "operating": is_operating(hours, t) }));
        }
    }
    json!(cases)
}

fn window_case(cadence: u32, offset: u32, hours: u32, t: i64) -> Value {
    let next = operating_window_at_or_after(cadence, offset, hours, t);
    json!({
        "cadenceSecs": cadence, "offsetSecs": offset, "hours": hours, "t": t.to_string(),
        "window": next.map(|w| w.to_string()),
    })
}

fn operating_windows() -> Value {
    let mut cases = Vec::new();
    // Cadences up to an hour (every valid mask has a next operating window), dividing the day or not; times before,
    // in and after the operating hours, around midnight, and before 1970.
    let times = [
        T0 - 2 * HOUR - 1,
        T0 - 1,
        T0,
        T0 + 8 * HOUR + 3_001, // after 17:50, the last 15-minute window of 17:00 offset 5 minutes
        T0 + 14 * HOUR + 1,    // 23:00:01
        T0 + 15 * HOUR - 1,    // 23:59:59
        -1,
        -DAY - 7,
        -3 * DAY + 12_345,
    ];
    for cadence in [1u32, 59, 900, 2_161, 3_599, 3_600] {
        let mut offsets = vec![0, 300 % cadence, 13 % cadence];
        offsets.dedup();
        for &offset in &offsets {
            for hours in masks() {
                for t in times {
                    cases.push(window_case(cadence, offset, hours, t));
                }
            }
        }
    }
    // Right after the last window of an operating hour: the next one is the first of that hour the next day, which
    // can be more than a day away when the cadence does not divide the day (a window 10 s into hour 9 at a 3599 s
    // cadence wraps to 59:45 the next day); and the 23 → 0 wrap with hours 23 and 0.
    let mut beyond_a_day = 0;
    for cadence in [899u32, 2_161, 3_599] {
        for offset in [0, ((T0 + 10) % cadence as i64) as u32] {
            for hours in [mask(&[0]), mask(&[9]), mask(&[23]), mask(&[23, 0])] {
                let mut w = oracle::schedule::window_at_or_after(cadence, offset, T0 - DAY).unwrap();
                let mut found = 0;
                while w < T0 + DAY && found < 2 {
                    if is_operating(hours, w) && !is_operating(hours, w + cadence as i64) {
                        let next = operating_window_at_or_after(cadence, offset, hours, w + 1).unwrap();
                        beyond_a_day += usize::from(next > w + DAY);
                        cases.push(window_case(cadence, offset, hours, w + 1));
                        found += 1;
                    }
                    w += cadence as i64;
                }
                assert_eq!(found, 2, "{cadence} {offset} {hours:#x}");
            }
        }
    }
    assert!(beyond_a_day > 0, "a next window more than a day away");
    // Cadences above an hour (hours must then be all 24, but the search is defined for any mask): ones that skip
    // hours, a whole day that never operates, a cadence drifting across the day beyond the horizon.
    for cadence in [3_601u32, 7_200, 86_399, 86_400, 86_401, 200_000, u32::MAX] {
        for offset in [0, (9 * HOUR) as u32 % cadence] {
            for hours in [ALL_HOURS, mask(&[9])] {
                for t in [T0 - 3 * DAY, T0 + 1, T0 + 12_345] {
                    cases.push(window_case(cadence, offset, hours, t));
                }
            }
        }
    }
    // The ends of time and a cadence of 0: refusals, never a panic or a wrap.
    for (cadence, offset, hours, t) in [
        (0, 0, ALL_HOURS, T0),
        (900, 0, ALL_HOURS, i64::MAX - 10),
        (900, 0, ALL_HOURS, i64::MAX - 6),
        (900, 0, mask(&[9]), i64::MAX - DAY),
        (u32::MAX, 0, ALL_HOURS, i64::MAX),
        (900, 0, ALL_HOURS, i64::MIN),
        (900, 0, mask(&[9]), i64::MIN),
        (1, 0, mask(&[23]), i64::MIN),
    ] {
        cases.push(window_case(cadence, offset, hours, t));
    }
    assert!(cases.iter().any(|c| c["window"].is_null()) && cases.iter().any(|c| !c["window"].is_null()));
    json!(cases)
}

fn missing_name(m: MissingRound) -> &'static str {
    match m {
        MissingRound::NotOpenedYet => "notOpenedYet",
        MissingRound::OutsideHours => "outsideHours",
        MissingRound::NeverOpened => "neverOpened",
        MissingRound::Unknown => "unknown",
    }
}

/// `window_creatable` and `missing_round` either side of both horizons and of the window start, for windows in and
/// outside the hours, including before 1970 and at the ends of time (where the time since the window saturates).
fn missing_rounds() -> Value {
    let (open, keep) = (OPEN_HORIZON_SECS as i64, MIN_ROUND_RETENTION_SECS as i64);
    let mut cases = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    // 14:00 UTC windows: one in 1970, one before it, one today.
    for w in [1_000_800i64, -10 * HOUR, T0 + 5 * HOUR] {
        for hours in [ALL_HOURS, 1 << 14, ALL_HOURS & !(1 << 14)] {
            for now in [
                i64::MIN,
                w - 600,
                w - 1,
                w,
                w + 1,
                w + open - 1,
                w + open,
                w + open + 1,
                w + keep - 1,
                w + keep,
                w + keep + 1,
                i64::MAX,
            ] {
                let missing = missing_round(hours, w, now);
                seen.insert(missing_name(missing));
                cases.push(json!({
                    "hours": hours, "windowStart": w.to_string(), "now": now.to_string(),
                    "creatable": window_creatable(w, now), "missing": missing_name(missing),
                }));
            }
        }
    }
    for (hours, w, now) in [(ALL_HOURS, i64::MAX, i64::MIN), (0, i64::MIN, i64::MAX), (1 << 23, i64::MIN, i64::MIN)] {
        let missing = missing_round(hours, w, now);
        cases.push(json!({
            "hours": hours, "windowStart": w.to_string(), "now": now.to_string(),
            "creatable": window_creatable(w, now), "missing": missing_name(missing),
        }));
    }
    assert_eq!(seen.len(), 4, "every branch of missing_round: {seen:?}");
    json!(cases)
}

#[test]
fn vectors_match_the_programs() {
    let mut accounts = rounds();
    accounts.push(feed_case());
    accounts.push(config_case());
    accounts.extend(verifier_cases());
    accounts.extend(commit_cases());
    accounts.push(pool_case());
    accounts.extend(market_cases());
    let doc = json!({
        "comment": "Generated by packages/chain/vectors (BLESS=1 cargo test -p chain-vectors). Do not edit.",
        "pdas": pdas(),
        "accounts": accounts,
        "refusedAccounts": refused_accounts(),
        "layouts": { "round": round_layout(), "feed": feed_layout() },
        "events": events().into_iter().chain(adapter_events()).collect::<Vec<_>>(),
        "largestEvents": largest_events(),
        "constants": {
            "openHorizonSecs": OPEN_HORIZON_SECS,
            "minRoundRetentionSecs": MIN_ROUND_RETENTION_SECS,
            "allHours": ALL_HOURS,
        },
        "hourOfDay": hours_of_day(),
        "isOperating": operating(),
        "operatingWindowAtOrAfter": operating_windows(),
        "missingRound": missing_rounds(),
    });
    write_or_check(PATH, &doc);
}

/// The constants the client takes from the crates that own them: Anchor's event tag (the prefix of every `emit_cpi!`
/// self-CPI's data) and the compute-unit limit of a transaction opening a market.
#[test]
fn constants_match_the_crates() {
    let doc = json!({
        "comment": "Generated by packages/chain/vectors (BLESS=1 cargo test -p chain-vectors). Do not edit.",
        "eventIxTag": hex::encode(EVENT_IX_TAG_LE),
        "openMarketComputeUnits": pmamm::OPEN_MARKET_COMPUTE_UNITS,
        "odds": {
            "openingPriorSamples": oracle::odds::OPENING_PRIOR_SAMPLES.get(),
            "variancePriorSamples": oracle::odds::VARIANCE_PRIOR_SAMPLES.get(),
            "minPriceBps": oracle::odds::MIN_PRICE_BPS,
            "maxPriceBps": oracle::odds::MAX_PRICE_BPS,
            "minCleanRounds": oracle::odds::MIN_CLEAN_ROUNDS,
            "minHourSamples": oracle::odds::MIN_HOUR_SAMPLES,
            "minExpectedValue": oracle::odds::MIN_EXPECTED_VALUE,
            "maxFailureRateBps": oracle::odds::MAX_FAILURE_RATE_BPS,
            "minFailureSamples": oracle::odds::MIN_FAILURE_SAMPLES,
            "maxValue": oracle::constants::MAX_VALUE,
            "bps": oracle::constants::BPS,
            "ratioFractionBits": oracle::histogram::RATIO_FRACTION_BITS,
        },
    });
    write_or_check(CONSTANTS_PATH, &doc);
}

/// A deterministic pseudo-random sequence (LCG) for synthetic histories.
struct Lcg(u64);

impl Lcg {
    fn next(&mut self, bound: u64) -> u64 {
        self.0 = self.0.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % bound
    }
}

/// A feed whose hour h recorded `samples(h)` values scattered around `mean(h)` by up to `spread(h)` (through
/// `HourStats::record`, as finalize does), with the given counters.
fn odds_feed(
    seed: u64,
    hours: u32,
    samples: impl Fn(usize) -> u32,
    mean: impl Fn(usize) -> u64,
    spread: impl Fn(usize) -> u64,
) -> Feed {
    let mut rng = Lcg(seed);
    let mut histogram = [HourStats::default(); 24];
    for (h, stats) in histogram.iter_mut().enumerate() {
        for _ in 0..samples(h) {
            let s = spread(h);
            let v = (mean(h) + rng.next(2 * s + 1)).saturating_sub(s);
            stats.record(v).unwrap();
        }
        stats.failures = (h % 5) as u32;
    }
    let recorded: u64 = histogram.iter().map(|s| s.samples as u64).sum();
    Feed { histogram, hours, clean_rounds: recorded, failures: recorded / 25, ..tokyo_feed() }
}

/// `oracle::odds` on synthetic feeds, every hour of the day, thresholds from 0 through the hour's mean to far above it
/// (sweeping z across the whole tail table) and at the value bounds.
fn odds_cases() -> Value {
    use oracle::constants::MAX_VALUE;
    use oracle::odds::FeedPricing;
    let all = ALL_HOURS;
    let day = (8..18).fold(0u32, |m, h| m | 1 << h);
    let feeds: Vec<(&str, Feed)> = vec![
        // Busy and over-dispersed, a few hours thin, one hour always zero, one quiet hour beside busy ones.
        (
            "busy",
            odds_feed(
                1,
                all,
                |h| match h {
                    0 => 0,
                    1 => 1,
                    2 => 2,
                    3 => 3,
                    _ => 12 + h as u32,
                },
                |h| {
                    if h == 4 {
                        0
                    } else if h == 5 {
                        5
                    } else {
                        40 + 9 * h as u64
                    }
                },
                |h| if h == 4 { 0 } else { 3 + 2 * h as u64 },
            ),
        ),
        // Operating 08:00-17:59 only: the pool is taken over those hours.
        (
            "daytime",
            odds_feed(
                2,
                day,
                |h| if (8..18).contains(&h) { 30 } else { 6 },
                |h| 100 + 20 * h as u64,
                |h| 10 + h as u64 * 3,
            ),
        ),
        // Too many failures.
        ("failing", Feed { failures: 400, ..odds_feed(3, all, |_| 20, |_| 60, |_| 15) }),
        // Retired.
        ("retired", Feed { status: FeedStatus::Retired, ..odds_feed(4, all, |_| 20, |_| 60, |_| 15) }),
        // Young: few clean rounds and recorded rounds.
        ("young", Feed { clean_rounds: 11, failures: 0, ..odds_feed(5, all, |h| (h % 4) as u32, |_| 30, |_| 6) }),
        // No pool: no hour has two samples.
        ("unpooled", odds_feed(6, all, |h| (h % 2) as u32, |_| 50, |_| 20)),
        // Poisson-like counts (ratio near 1) and huge values near MAX_VALUE.
        ("huge", odds_feed(7, all, |_| 24, |_| u32::MAX as u64 - 1_000_000, |_| 1_000_000)),
    ];
    let mut out = Vec::new();
    for (name, feed) in feeds {
        let pricing = FeedPricing::of(&feed);
        let mut windows = Vec::new();
        for h in 0..24i64 {
            let window_start = T0 - T0.rem_euclid(DAY) + h * HOUR + 120;
            let stats = feed.hour_stats(window_start);
            let mean = stats.mean().unwrap_or(0);
            let sd = stats.std_dev().unwrap_or(0).max(1);
            let mut thresholds: Vec<u64> =
                vec![0, 1, mean.saturating_sub(1), mean, mean + 1, MAX_VALUE - 1, MAX_VALUE, u64::MAX];
            thresholds.extend((1..=9).map(|k| mean.saturating_sub(k * sd / 2)));
            thresholds.extend((1..=9).map(|k| mean.saturating_add(k * sd / 2)));
            thresholds.sort_unstable();
            thresholds.dedup();
            let cases: Vec<Value> = thresholds
                .into_iter()
                .map(|k| {
                    let eligible = match pricing.check_eligible(window_start, k) {
                        Ok(()) => Value::Null,
                        Err(anchor_lang::error::Error::AnchorError(e)) => json!(e.error_name),
                        Err(e) => panic!("unexpected error {e:?}"),
                    };
                    json!({
                        "threshold": k.to_string(),
                        "probabilityBps": pricing.history_probability_bps(window_start, k),
                        "openingPriceBps": pricing.opening_price_bps(window_start, k),
                        "refusal": eligible,
                    })
                })
                .collect();
            windows.push(json!({ "windowStart": window_start.to_string(), "thresholds": cases }));
        }
        out.push(json!({
            "name": name,
            "hex": allocated(&feed, 8 + Feed::INIT_SPACE),
            "pooledScaled": pricing.prior().map(|p| p.pooled.scaled().to_string()),
            "windows": windows,
        }));
    }
    json!(out)
}

#[test]
fn odds_match_the_oracle() {
    let doc = json!({
        "comment": "Generated by packages/chain/vectors (BLESS=1 cargo test -p chain-vectors). Do not edit.",
        "feeds": odds_cases(),
    });
    write_or_check(ODDS_PATH, &doc);
}

/// Writes `doc` to `path` under `BLESS`; otherwise fails if the committed file differs from it.
fn write_or_check(path: &str, doc: &Value) {
    let text = serde_json::to_string_pretty(doc).unwrap() + "\n";
    if std::env::var_os("BLESS").is_some() {
        std::fs::write(path, &text).unwrap();
    }
    let committed = std::fs::read_to_string(path).unwrap_or_default();
    assert!(committed == text, "{path} is stale: run BLESS=1 cargo test -p chain-vectors");
}
