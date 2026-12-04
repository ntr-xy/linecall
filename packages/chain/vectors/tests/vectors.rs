//! Writes the vectors `@parallax/chain` is checked against (`packages/chain/test/vectors.json`), from the programs'
//! own Rust: the `oracle::state` and `pmamm` PDA helpers, account structs serialized by Anchor, and `Round::outcome`,
//! `Round::phase` and `Feed` cadence semantics. The test fails if the committed file differs from what the Rust code
//! produces now; `BLESS=1 cargo test -p chain-vectors` rewrites it.
//!
//! Expected values use the JSON form the TS tests compare against: field names in Anchor's camelCase, public keys in
//! base58, u64/i64/u128 as decimal strings, u8/u16/u32 as numbers, byte arrays as lowercase hex, unit enums by their
//! camelCase variant name, `None` as null.

use anchor_lang::prelude::Pubkey;
use anchor_lang::AccountSerialize;
use oracle::constants::{MIN_ROUND_RETENTION_SECS, OPEN_HORIZON_SECS};
use oracle::state::*;
use serde_json::{json, Value};

const PATH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../test/vectors.json");

fn pk(n: u8) -> Pubkey {
    Pubkey::new_from_array([n; 32])
}

fn b58(p: &Pubkey) -> Value {
    json!(p.to_string())
}

fn hex32(b: &[u8; 32]) -> Value {
    json!(hex::encode(b))
}

fn bytes<T: AccountSerialize>(account: &T) -> Value {
    let mut out = Vec::new();
    account.try_serialize(&mut out).unwrap();
    json!(hex::encode(out))
}

// ---------------------------------------------------------------------------------------------------------------------
// PDAs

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
    for window_start in [1_796_461_200i64, 0, -600, i64::MAX, i64::MIN] {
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

    let pm_amm_market = pk(9);
    let pmamm_authority = Pubkey::find_program_address(&[pmamm::AUTHORITY_SEED], &pmamm::ID).0;
    let market = Pubkey::find_program_address(&[pmamm::MARKET_SEED, pm_amm_market.as_ref()], &pmamm::ID).0;
    json!({
        "oracleProgram": b58(&oracle::ID),
        "pmammProgram": b58(&pmamm::ID),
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
    })
}

fn rounds() -> Vec<Value> {
    let base = Round {
        feed: feed_address("tokyo-yasukuni"),
        window_start: 1_796_461_200,
        next_window_start: 1_796_461_800,
        spec_hash: [0xb7; 32],
        spec_version: 3,
        quorum: 2,
        tolerance: Tolerance { abs: 2, bps: 300 },
        slash_amount: 5_000_000,
        round_retention_secs: 86_400,
        commit_start: 1_796_461_290,
        commit_end: 1_796_461_770,
        reveal_end: 1_796_461_890,
        commit_count: 3,
        reveal_count: 2,
        settled_count: 1,
        payer: pk(3),
        bump: 254,
        settled_at: 0,
        reward_per_agreeing: 0,
        result: OutcomeRecord::default(),
    };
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
            settled_at: if settled { 1_796_461_900 } else { 0 },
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
        cases.push(json!({
            "account": "round",
            "case": name,
            "hex": bytes(&round),
            "expected": round_json(&round),
            "outcome": outcome_json(&round.outcome().unwrap()),
            "phases": phases,
            "retainedUntil": round.retained_until().unwrap().to_string(),
        }));
    }
    // Bytes this program never writes: an unknown tag and an unknown fail reason. `outcome()` refuses both.
    for (name, record) in [
        ("unknown tag", OutcomeRecord { tag: 3, ..Default::default() }),
        ("unknown reason", OutcomeRecord { tag: OutcomeRecord::FAILED, reason: 6, ..Default::default() }),
    ] {
        let round = Round { result: record, ..base };
        assert!(round.outcome().is_err());
        cases.push(json!({
            "account": "round",
            "case": name,
            "hex": bytes(&round),
            "expected": round_json(&round),
            "outcome": null,
            "phases": [],
            "retainedUntil": round.retained_until().unwrap().to_string(),
        }));
    }
    // Retention below and above the MIN_ROUND_RETENTION_SECS floor, settled before and after the window start:
    // `retained_until` counts at least the floor from the later of the two.
    for (name, retention, settled_at) in [
        ("retention below the floor, settled after the window", 6 * 3_600, base.window_start + 700),
        ("retention below the floor, settled before the window", 6 * 3_600, base.window_start - 100),
        ("retention above the floor", 2 * MIN_ROUND_RETENTION_SECS, base.window_start + 700),
    ] {
        let outcome = Outcome::Failed { reason: FailReason::NoQuorum };
        let round = Round { round_retention_secs: retention, settled_at, result: outcome.into(), ..base };
        cases.push(json!({
            "account": "round",
            "case": name,
            "hex": bytes(&round),
            "expected": round_json(&round),
            "outcome": outcome_json(&outcome),
            "phases": [],
            "retainedUntil": round.retained_until().unwrap().to_string(),
        }));
    }
    cases
}

/// `window_creatable` and `absence_means_never_opened` around both horizons.
fn horizons() -> Value {
    let w: i64 = 1_796_461_200;
    let (open, keep) = (OPEN_HORIZON_SECS as i64, MIN_ROUND_RETENTION_SECS as i64);
    [w - 600, w, w + open - 1, w + open, w + keep - 1, w + keep, i64::MAX]
        .iter()
        .map(|&now| {
            json!({
                "windowStart": w.to_string(),
                "now": now.to_string(),
                "creatable": window_creatable(w, now),
                "neverOpened": absence_means_never_opened(w, now),
            })
        })
        .collect()
}

fn feed_case() -> Value {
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
    let feed = Feed {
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
        name: "tokyo-yasukuni".into(),
        spec_uri: "specs/b779fb27.json".into(),
    };
    let next: Vec<Value> = [1_796_461_200i64, 1_796_461_319, 1_796_461_320, 1_796_461_321, -1, 0]
        .iter()
        .map(|&t| json!({ "t": t.to_string(), "next": feed.next_window_after(t).to_string(), "aligned": feed.is_aligned(t) }))
        .collect();
    json!({
        "account": "feed",
        "case": "tokyo",
        "hex": bytes(&feed),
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
            "name": feed.name,
            "specUri": feed.spec_uri,
        },
        "tagText": feed.tag(),
        "cadence": next,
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
        "hex": bytes(&config),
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
                "hex": bytes(&v),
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
                "hex": bytes(&c),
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
        "hex": bytes(&pool),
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
            spec_hash: [0xb7; 32],
            threshold: 35,
            window_start: 1_796_461_200,
            attempts: 2,
            max_attempts: pmamm::MAX_ATTEMPTS,
            status,
            bump: 247,
        };
        json!({
            "account": "market",
            "case": name,
            "hex": bytes(&m),
            "expected": {
                "pmAmmMarket": b58(&m.pm_amm_market),
                "feed": b58(&m.feed),
                "specHash": hex32(&m.spec_hash),
                "threshold": m.threshold.to_string(),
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

fn hours() -> Value {
    [0i64, 3_599, 3_600, 86_399, 86_400, -1, 1_796_461_200]
        .iter()
        .map(|&t| json!({ "t": t.to_string(), "hour": hour_of_day(t) }))
        .collect()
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
        "hourOfDay": hours(),
        "horizons": horizons(),
        "constants": {
            "openHorizonSecs": OPEN_HORIZON_SECS,
            "minRoundRetentionSecs": MIN_ROUND_RETENTION_SECS,
        },
    });
    let text = serde_json::to_string_pretty(&doc).unwrap() + "\n";
    if std::env::var_os("BLESS").is_some() {
        std::fs::write(PATH, &text).unwrap();
    }
    let committed = std::fs::read_to_string(PATH).unwrap_or_default();
    assert!(committed == text, "{PATH} is stale: run BLESS=1 cargo test -p chain-vectors");
}
