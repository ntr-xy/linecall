//! A round from open to close, with rewards, penalties and rent reclaim.

use anchor_lang::prelude::Pubkey;
use oracle::error::OracleError;
use oracle::state::*;
use parallax_core::status::ReadingStatus;
use solana_signer::Signer;

use crate::common::*;

#[test]
fn full_lifecycle_settles_rewards_and_reclaims_rent() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(3);
    let window_start = T0 + CADENCE as i64;

    // Open: snapshots the feed's spec, quorum and tolerance and derives the deadlines.
    let round_address = env.open_round(feed, window_start);
    let round = env.get::<Round>(&round_address);
    assert_eq!(round_address, oracle::state::round_address(&feed, window_start));
    assert_eq!(round.feed, feed);
    assert_eq!(round.window_start, window_start);
    assert_eq!(round.next_window_start, window_start + CADENCE as i64);
    assert_eq!(round.spec_hash, tokyo_spec_hash());
    assert_eq!(round.spec_version, 1);
    assert_eq!((round.quorum, round.tolerance), (PARAMS.quorum, PARAMS.tolerance));
    assert_eq!(round.commit_start, window_start + 180);
    assert_eq!(round.commit_end, window_start + 240);
    assert_eq!(round.reveal_end, window_start + 300);
    assert_eq!(round.payer, env.admin.pubkey());
    assert_eq!(round.outcome, Outcome::Pending);
    assert_eq!(round.phase(env.now()), Phase::Open);
    assert_eq!(round.phase(window_start), Phase::Observing);
    assert_eq!(env.get::<Feed>(&feed).rounds_opened, 1);
    let round_rent = env.lamports(&round_address);

    let readings = [Reading::ok(35, ROOT_A), Reading::ok(36, ROOT_A), Reading::ok(35, ROOT_A)];

    // Commit phase only.
    env.warp_to(window_start + 10);
    assert_err(env.try_commit(&vs[0], round_address, &readings[0]), OracleError::NotCommitPhase);
    env.warp_to(round.commit_start);
    // Only the operator commits for its verifier.
    let stranger = env.funded();
    assert_err(env.try_commit_with(&stranger, vs[0].address, round_address, [1; 32]), OracleError::NotOperator);
    for (v, r) in vs.iter().zip(&readings) {
        assert_ok(env.try_commit(v, round_address, r));
    }
    assert_eq!(env.get::<Round>(&round_address).commit_count, 3);
    assert_eq!(env.get::<Verifier>(&vs[0].address).open_commits, 1);
    assert_err(env.try_reveal(&vs[0], round_address, &readings[0]), OracleError::NotRevealPhase);

    // Reveal phase only.
    env.warp_to(round.commit_end);
    let late = env.verifier();
    assert_err(env.try_commit(&late, round_address, &readings[0]), OracleError::NotCommitPhase);
    for (v, r) in vs.iter().zip(&readings) {
        assert_ok(env.try_reveal(v, round_address, r));
    }
    assert_err(env.try_reveal(&vs[0], round_address, &readings[0]), OracleError::AlreadyRevealed);
    let commit = env.get::<Commit>(&commit_address(&round_address, &vs[1].address));
    assert_eq!(commit.reveal, Some(Revealed { value: 36, evidence_root: ROOT_A, status: ReadingStatus::Ok.code() }));
    assert_eq!(env.get::<Round>(&round_address).reveal_count, 3);

    // Finalize after the reveal phase, once.
    let all: Vec<&TestVerifier> = vs.iter().collect();
    assert_err(env.try_finalize(round_address, &all), OracleError::NotSettlingPhase);
    env.warp_to(round.reveal_end);
    assert_eq!(env.get::<Round>(&round_address).phase(env.now()), Phase::Settling);
    assert_ok(env.try_finalize(round_address, &all));
    let round = env.get::<Round>(&round_address);
    assert_eq!(round.outcome, Outcome::Final { value: 35, evidence_root: ROOT_A });
    assert_eq!(round.phase(env.now()), Phase::Final);
    assert_err(env.try_finalize(round_address, &all), OracleError::NotSettlingPhase);

    // Feed statistics and the hour-of-day histogram (window at 09:10 UTC).
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.clean_rounds, f.failures), (1, 0));
    assert_eq!(f.histogram[9], HourStats { samples: 1, failures: 0, sum: 35, sum_sq: 35 * 35 });
    assert_eq!(f.hour_stats(window_start).mean(), Some(35));
    assert!(f.histogram.iter().enumerate().all(|(h, s)| h == 9 || *s == HourStats::default()));

    // The round stays until its commits are closed and the retention period passes.
    assert_err(env.try_close_round(round_address), OracleError::CommitsOpen);
    for v in &vs {
        let commit_address = commit_address(&round_address, &v.address);
        let operator_before = env.lamports(&v.operator.pubkey());
        let commit_rent = env.lamports(&commit_address);
        assert_ok(env.try_close_commit(round_address, v.address));
        assert!(!env.exists(&commit_address));
        assert_eq!(env.lamports(&v.operator.pubkey()), operator_before + commit_rent);
        let verifier = env.get::<Verifier>(&v.address);
        assert_eq!((verifier.shares, verifier.agreements, verifier.rounds_served), (1, 1, 1));
        assert_eq!((verifier.open_commits, verifier.slashes, verifier.stake), (0, 0, PARAMS.min_stake));
    }
    assert_eq!(env.get::<RewardPool>(&pool_address()).total_shares, 3);
    assert_eq!(env.get::<Round>(&round_address).settled_count, 3);

    assert_eq!(round.settled_at, round.reveal_end);
    assert_err(env.try_close_round(round_address), OracleError::RetentionNotOver);
    env.warp_to(round.settled_at + PARAMS.round_retention_secs as i64 - 1);
    assert_err(env.try_close_round(round_address), OracleError::RetentionNotOver);
    env.warp_to(round.settled_at + PARAMS.round_retention_secs as i64);
    let payer_before = env.lamports(&env.admin.pubkey());
    assert_ok(env.try_close_round(round_address));
    assert!(!env.exists(&round_address));
    assert_eq!(env.lamports(&env.admin.pubkey()), payer_before + round_rent);
}

#[test]
fn rewards_are_claimed_pro_rata_by_shares() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(3);
    let all: Vec<&TestVerifier> = vs.iter().collect();

    // Round 1: all three agree. Round 2: only the first two take part.
    let ok = Some(Reading::ok(35, ROOT_A));
    let (r1, _) = env.run_round(feed, T0 + 600, &all, &[ok, ok, ok]);
    let (r2, _) = env.run_round(feed, T0 + 1_200, &all[..2], &[ok, ok]);
    for v in &vs {
        assert_ok(env.try_close_commit(r1, v.address));
    }
    for v in &vs[..2] {
        assert_ok(env.try_close_commit(r2, v.address));
    }
    assert_eq!(env.get::<RewardPool>(&pool_address()).total_shares, 5);

    assert_err(env.claim_rewards(&vs[0]), OracleError::NothingToClaim);
    assert_ok(env.deposit_rewards(1_000));
    assert_eq!(env.balance(&reward_vault_address(&env.mint)), 1_000);

    // 2/5 of 1000; then 2/3 of 600; then the remaining 1/1.
    let before: Vec<u64> = vs.iter().map(|v| env.balance(&v.token)).collect();
    assert_ok(env.claim_rewards(&vs[0]));
    assert_ok(env.claim_rewards(&vs[1]));
    assert_ok(env.claim_rewards(&vs[2]));
    let got: Vec<u64> = vs.iter().zip(&before).map(|(v, b)| env.balance(&v.token) - b).collect();
    assert_eq!(got, vec![400, 400, 200]);
    assert_eq!(env.balance(&reward_vault_address(&env.mint)), 0);
    let pool = env.get::<RewardPool>(&pool_address());
    assert_eq!((pool.total_shares, pool.shares_issued, pool.claimed), (0, 5, 1_000));
    assert_eq!(env.get::<Verifier>(&vs[0].address).claimed, 400);
    assert_err(env.claim_rewards(&vs[0]), OracleError::NoShares);

    // Only the verifier's authority claims.
    let mut impostor = env.verifier();
    impostor.address = vs[0].address;
    assert_err(env.claim_rewards(&impostor), OracleError::NotVerifierAuthority);
}

#[test]
fn penalties_fund_the_pool_and_non_ok_reveals_are_neutral() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(6);
    let all: Vec<&TestVerifier> = vs.iter().collect();
    let readings = [
        Some(Reading::ok(35, ROOT_A)),
        Some(Reading::ok(35, ROOT_A)),
        Some(Reading::ok(36, ROOT_A)),
        Some(Reading::ok(50, ROOT_A)), // ok but out of tolerance: penalty
        None,                          // never reveals: penalty
        Some(Reading::failed(ReadingStatus::FeedDown, ROOT_B)), // could not read: neither
    ];
    let (round, outcome) = env.run_round(feed, T0 + 600, &all, &readings);
    assert_eq!(outcome, Outcome::Final { value: 35, evidence_root: ROOT_A });

    for v in &vs {
        assert_ok(env.try_close_commit(round, v.address));
    }
    let state: Vec<Verifier> = vs.iter().map(|v| env.get::<Verifier>(&v.address)).collect();
    let summary: Vec<(u64, u64, u64, u64)> = state.iter().map(|v| (v.shares, v.slashes, v.slashed, v.stake)).collect();
    let full = PARAMS.min_stake;
    let cut = full - PARAMS.slash_amount;
    assert_eq!(
        summary,
        vec![(1, 0, 0, full), (1, 0, 0, full), (1, 0, 0, full), (0, 1, 100, cut), (0, 1, 100, cut), (0, 0, 0, full)]
    );
    assert!(state.iter().all(|v| v.rounds_served == 1 && v.open_commits == 0));
    assert_eq!(env.balance(&reward_vault_address(&env.mint)), 2 * PARAMS.slash_amount);
    assert_eq!(env.balance(&stake_vault_address(&env.mint)), 6 * full - 2 * PARAMS.slash_amount + PARAMS.feed_bond);

    // Slashed below the minimum: inactive until topped up.
    let r2 = env.open_round(feed, T0 + 1_200);
    env.warp_to(env.get::<Round>(&r2).commit_start);
    assert_err(env.try_commit(&vs[3], r2, &Reading::ok(1, ROOT_A)), OracleError::VerifierInactive);
    assert_ok(env.add_stake(&vs[3], PARAMS.slash_amount));
    assert_ok(env.try_commit(&vs[3], r2, &Reading::ok(1, ROOT_A)));
}

#[test]
fn stake_moves_only_without_open_commits_and_the_operator_rotates() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let (result, _) = env.try_register_verifier(PARAMS.min_stake - 1);
    assert_err(result, OracleError::StakeBelowMinimum);
    let vs = env.verifiers(2);

    let round = env.open_round(feed, T0 + 600);
    let deadlines = env.get::<Round>(&round);
    env.warp_to(deadlines.commit_start);
    let reading = Reading::ok(35, ROOT_A);
    assert_ok(env.try_commit(&vs[0], round, &reading));
    assert_ok(env.try_commit(&vs[1], round, &reading));
    assert_err(env.withdraw_stake(&vs[0], 1), OracleError::VerifierHasOpenCommits);

    // The authority rotates the operator; the old key can no longer reveal.
    let old_operator = vs[0].operator.insecure_clone();
    let new_operator = env.funded();
    let mut stranger = env.verifier();
    stranger.address = vs[0].address;
    assert_err(env.set_operator(&stranger, new_operator.pubkey()), OracleError::NotVerifierAuthority);
    assert_ok(env.set_operator(&vs[0], new_operator.pubkey()));
    env.warp_to(deadlines.commit_end);
    let r = reading;
    assert_err(env.try_reveal_raw(&old_operator, vs[0].address, round, r.raw()), OracleError::NotOperator);
    assert_ok(env.try_reveal_raw(&new_operator, vs[0].address, round, r.raw()));
    assert_ok(env.try_reveal(&vs[1], round, &reading));
    env.warp_to(deadlines.reveal_end);
    assert_ok(env.try_finalize(round, &[&vs[0], &vs[1]]));
    // The commit's rent goes back to the operator that paid it, not the current one.
    let before = env.lamports(&old_operator.pubkey());
    assert_ok(env.try_close_commit(round, vs[0].address));
    assert!(env.lamports(&old_operator.pubkey()) > before);

    let before = env.balance(&vs[0].token);
    assert_err(env.withdraw_stake(&vs[0], PARAMS.min_stake + 1), OracleError::InsufficientStake);
    assert_ok(env.withdraw_stake(&vs[0], PARAMS.min_stake));
    assert_eq!(env.balance(&vs[0].token), before + PARAMS.min_stake);
    assert_eq!(env.get::<Verifier>(&vs[0].address).stake, 0);
    let _: Pubkey = vs[1].address;
}
