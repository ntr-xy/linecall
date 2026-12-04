//! A round from open to close, with admission, rewards, penalties and rent reclaim.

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

    // Open: snapshots the feed's spec, quorum and tolerance and the config's penalty, and derives the deadlines.
    let round_address = env.open_round(feed, window_start);
    let round = env.get::<Round>(&round_address);
    assert_eq!(round_address, oracle::state::round_address(&feed, window_start));
    assert_eq!(round.feed, feed);
    assert_eq!(round.window_start, window_start);
    assert_eq!(round.next_window_start, window_start + CADENCE as i64);
    assert_eq!(round.spec_hash, tokyo_spec_hash());
    assert_eq!(round.spec_version, 1);
    assert_eq!((round.quorum, round.tolerance, round.slash_amount), (PARAMS.quorum, PARAMS.tolerance, 100));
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

    // Finalize after the reveal phase, once. It mints the round's three shares.
    let all: Vec<&TestVerifier> = vs.iter().collect();
    assert_err(env.try_finalize(round_address, &all), OracleError::NotSettlingPhase);
    env.warp_to(round.reveal_end);
    assert_eq!(env.get::<Round>(&round_address).phase(env.now()), Phase::Settling);
    assert_ok(env.try_finalize(round_address, &all));
    let round = env.get::<Round>(&round_address);
    assert_eq!(round.outcome, Outcome::Final { value: 35, evidence_root: ROOT_A });
    assert_eq!(round.phase(env.now()), Phase::Final);
    assert_eq!(round.settled_at, round.reveal_end);
    assert_eq!(env.get::<RewardPool>(&pool_address()).total_shares, 3);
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
        assert_eq!((verifier.open_commits, verifier.slashes, verifier.stake), (0, 0, STAKE));
    }
    assert_eq!(env.get::<RewardPool>(&pool_address()).total_shares, 3);
    assert_eq!(env.get::<Round>(&round_address).settled_count, 3);

    assert_err(env.try_close_round(round_address), OracleError::RetentionNotOver);
    env.warp_to(round.settled_at + PARAMS.round_retention_secs as i64 - 1);
    assert_err(env.try_close_round(round_address), OracleError::RetentionNotOver);
    env.warp_to(round.settled_at + PARAMS.round_retention_secs as i64);
    let payer_before = env.lamports(&env.admin.pubkey());
    assert_ok(env.try_close_round(round_address));
    assert!(!env.exists(&round_address));
    assert_eq!(env.lamports(&env.admin.pubkey()), payer_before + round_rent);
}

/// Tokens reach the pool before any share, between two rounds, and after both (plus one slashed stake). Each is
/// split over the shares minted before it, whatever order the commits are closed in.
fn reward_scenario(reverse_closing: bool) -> Vec<u64> {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(4);
    let (a, b, c, d) = (&vs[0], &vs[1], &vs[2], &vs[3]);
    let ok = Some(Reading::ok(35, ROOT_A));
    let vault = reward_vault_address(&env.mint);

    // Before any share: unallocated until round 1 mints A, B and C one share each.
    assert_ok(env.deposit_rewards(600));
    let (r1, _) = env.run_round(feed, T0 + 600, &[a, b, c], &[ok, ok, ok]);
    assert_eq!(env.get::<Round>(&r1).acc_at_settle, 0);
    assert_err(env.claim_rewards(a), OracleError::NoShares);
    // Between the rounds: 300 more. Round 2 mints A and B a share each; D commits and never reveals.
    assert_ok(env.deposit_rewards(300));
    let (r2, _) = env.run_round(feed, T0 + 1_200, &[a, b, d], &[ok, ok, None]);
    assert_eq!(env.get::<RewardPool>(&pool_address()).total_shares, 5);
    // After both: 500, and D's penalty (100) when its commit closes.
    assert_ok(env.deposit_rewards(500));

    let mut closing = vec![(r1, a), (r1, b), (r1, c), (r2, a), (r2, b), (r2, d)];
    if reverse_closing {
        closing.reverse();
    }
    for (round, v) in closing {
        assert_ok(env.try_close_commit(round, v.address));
    }
    assert_eq!(env.balance(&vault), 1_500);

    let before: Vec<u64> = vs.iter().map(|v| env.balance(&v.token)).collect();
    for v in [a, b, c] {
        assert_ok(env.claim_rewards(v));
        assert_err(env.claim_rewards(v), OracleError::NothingToClaim);
    }
    assert_err(env.claim_rewards(d), OracleError::NoShares);
    let pool = env.get::<RewardPool>(&pool_address());
    assert_eq!((pool.total_shares, pool.claimed, pool.accounted), (5, 1_500, 0));
    assert_eq!(env.balance(&vault), 0);
    vs.iter().zip(&before).map(|(v, b)| env.balance(&v.token) - b).collect()
}

#[test]
fn rewards_accrue_per_share_whatever_the_closing_order() {
    // 600 + 300 before round 2: over A, B, C (300 each). 500 + 100 after: over 5 shares (120 each).
    let expected = vec![300 + 2 * 120, 300 + 2 * 120, 300 + 120, 0];
    assert_eq!(reward_scenario(false), expected);
    assert_eq!(reward_scenario(true), expected);
}

#[test]
fn only_the_verifier_authority_claims() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(2);
    let ok = Some(Reading::ok(35, ROOT_A));
    let (round, _) = env.run_round(feed, T0 + 600, &[&vs[0], &vs[1]], &[ok, ok]);
    assert_ok(env.try_close_commit(round, vs[0].address));
    assert_ok(env.deposit_rewards(100));
    let mut impostor = env.verifier();
    impostor.address = vs[0].address;
    assert_err(env.claim_rewards(&impostor), OracleError::NotVerifierAuthority);
    assert_ok(env.claim_rewards(&vs[0]));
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
    assert_eq!(env.get::<RewardPool>(&pool_address()).total_shares, 3);

    // The penalty is the round's snapshot, not the config's current value.
    let admin = env.admin.insecure_clone();
    assert_ok(env.update_config(&admin, ConfigParams { slash_amount: 300, ..PARAMS }));
    for v in &vs {
        assert_ok(env.try_close_commit(round, v.address));
    }
    let state: Vec<Verifier> = vs.iter().map(|v| env.get::<Verifier>(&v.address)).collect();
    let summary: Vec<(u64, u64, u64, u64)> = state.iter().map(|v| (v.shares, v.slashes, v.slashed, v.stake)).collect();
    let cut = STAKE - PARAMS.slash_amount;
    assert_eq!(
        summary,
        vec![
            (1, 0, 0, STAKE),
            (1, 0, 0, STAKE),
            (1, 0, 0, STAKE),
            (0, 1, 100, cut),
            (0, 1, 100, cut),
            (0, 0, 0, STAKE)
        ]
    );
    assert!(state.iter().all(|v| v.rounds_served == 1 && v.open_commits == 0));
    assert_eq!(env.balance(&reward_vault_address(&env.mint)), 2 * PARAMS.slash_amount);
    assert_eq!(env.balance(&stake_vault_address(&env.mint)), 6 * STAKE - 2 * PARAMS.slash_amount + PARAMS.feed_bond);
}

#[test]
fn stake_must_cover_a_penalty_for_every_open_commit() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let (result, _) = env.try_register_verifier(PARAMS.min_stake - 1);
    assert_err(result, OracleError::StakeBelowMinimum);
    let v = env.approved_verifier(PARAMS.min_stake);

    // A second commit while the first is unsettled needs min_stake + one slash_amount.
    let r1 = env.open_round(feed, T0 + 600);
    let r2 = env.open_round(feed, T0 + 1_200);
    let (d1, d2) = (env.get::<Round>(&r1), env.get::<Round>(&r2));
    env.warp_to(d1.commit_start);
    assert_ok(env.try_commit(&v, r1, &Reading::ok(1, ROOT_A)));
    env.warp_to(d2.commit_start);
    assert_eq!(env.get::<Verifier>(&v.address).open_commits, 1);
    assert_err(env.try_commit(&v, r2, &Reading::ok(1, ROOT_A)), OracleError::VerifierInactive);
    assert_ok(env.add_stake(&v, PARAMS.slash_amount));
    assert_ok(env.try_commit(&v, r2, &Reading::ok(1, ROOT_A)));
}

#[test]
fn only_approved_verifiers_commit() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let admin = env.admin.insecure_clone();
    let (result, pending) = env.try_register_verifier(STAKE);
    assert_ok(result);
    assert_eq!(env.get::<Verifier>(&pending.address).status, VerifierStatus::Pending);
    let v = env.verifier();

    let r1 = env.open_round(feed, T0 + 600);
    let d1 = env.get::<Round>(&r1);
    env.warp_to(d1.commit_start);
    let reading = Reading::ok(35, ROOT_A);
    assert_err(env.try_commit(&pending, r1, &reading), OracleError::VerifierNotApproved);
    let stranger = env.funded();
    assert_err(env.approve_verifier(&stranger, pending.address), OracleError::NotConfigAuthority);
    assert_ok(env.approve_verifier(&admin, pending.address));
    assert_ok(env.try_commit(&pending, r1, &reading));
    assert_ok(env.try_commit(&v, r1, &reading));

    // Revoked mid-round: its commit still reveals and settles, but it cannot commit again.
    assert_err(env.revoke_verifier(&stranger, v.address), OracleError::NotConfigAuthority);
    assert_ok(env.revoke_verifier(&admin, v.address));
    assert_eq!(env.get::<Verifier>(&v.address).status, VerifierStatus::Revoked);
    env.warp_to(d1.commit_end);
    assert_ok(env.try_reveal(&pending, r1, &reading));
    assert_ok(env.try_reveal(&v, r1, &reading));
    env.warp_to(d1.reveal_end);
    assert_ok(env.try_finalize(r1, &[&pending, &v]));
    assert_ok(env.try_close_commit(r1, v.address));
    assert_eq!(env.get::<Verifier>(&v.address).shares, 1);

    let r2 = env.open_round(feed, T0 + 1_200);
    env.warp_to(env.get::<Round>(&r2).commit_start);
    assert_err(env.try_commit(&v, r2, &reading), OracleError::VerifierNotApproved);
}

#[test]
fn stake_moves_only_without_open_commits_and_the_operator_rotates() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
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
    assert_err(env.withdraw_stake(&vs[0], STAKE + 1), OracleError::InsufficientStake);
    assert_ok(env.withdraw_stake(&vs[0], STAKE));
    assert_eq!(env.balance(&vs[0].token), before + STAKE);
    assert_eq!(env.get::<Verifier>(&vs[0].address).stake, 0);
}
