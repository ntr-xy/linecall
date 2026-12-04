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

    // Open: snapshots the feed's spec, quorum and tolerance and the config's penalty and retention, and derives the
    // deadlines.
    let round_address = env.open_round(feed, window_start);
    let round = env.get::<Round>(&round_address);
    assert_eq!(round_address, oracle::state::round_address(&feed, window_start));
    assert_eq!(round.feed, feed);
    assert_eq!(round.window_start, window_start);
    assert_eq!(round.next_window_start, window_start + CADENCE as i64);
    assert_eq!(round.spec_hash, tokyo_spec_hash());
    assert_eq!(round.spec_version, 1);
    assert_eq!((round.quorum, round.tolerance), (PARAMS.quorum, PARAMS.tolerance));
    assert_eq!((round.slash_amount, round.round_retention_secs), (PARAMS.slash_amount, PARAMS.round_retention_secs));
    assert_eq!(round.commit_start, window_start + 180);
    assert_eq!(round.commit_end, window_start + 240);
    assert_eq!(round.reveal_end, window_start + 300);
    assert_eq!(round.payer, env.admin.pubkey());
    assert_eq!(round.outcome().unwrap(), Outcome::Pending);
    assert_eq!(round.phase(env.now()).unwrap(), Phase::Open);
    assert_eq!(round.phase(window_start).unwrap(), Phase::Observing);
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
    let v0 = env.get::<Verifier>(&vs[0].address);
    assert_eq!((v0.open_commits, v0.exposure), (1, PARAMS.slash_amount));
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

    // Finalize after the reveal phase, once. It allocates the 300 deposited so far to the three agreeing reveals.
    assert_ok(env.deposit_rewards(300));
    let all: Vec<&TestVerifier> = vs.iter().collect();
    assert_err(env.try_finalize(round_address, &all), OracleError::NotSettlingPhase);
    env.warp_to(round.reveal_end);
    assert_eq!(env.get::<Round>(&round_address).phase(env.now()).unwrap(), Phase::Settling);
    assert_ok(env.try_finalize(round_address, &all));
    let round = env.get::<Round>(&round_address);
    assert_eq!(round.outcome().unwrap(), Outcome::Final { value: 35, evidence_root: ROOT_A });
    assert_eq!(round.phase(env.now()).unwrap(), Phase::Final);
    assert_eq!((round.settled_at, round.reward_per_agreeing), (round.reveal_end, 100));
    assert_eq!(env.get::<RewardPool>(&pool_address()).allocated, 300);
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
        assert_eq!((verifier.pending_rewards, verifier.agreements, verifier.rounds_served), (100, 1, 1));
        assert_eq!((verifier.open_commits, verifier.exposure, verifier.slashes, verifier.stake), (0, 0, 0, STAKE));
    }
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

/// Deposits before any round, then a failed round, then two Final rounds with deposits between, and one verifier
/// slashed. Returns what each of A, B, C, D claimed.
fn reward_scenario(reverse_closing: bool) -> Vec<u64> {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(4);
    let (a, b, c, d) = (&vs[0], &vs[1], &vs[2], &vs[3]);
    let ok = Some(Reading::ok(35, ROOT_A));
    let vault = reward_vault_address(&env.mint);
    let treasury = treasury_address(&env.mint);

    // 600 before anything, then a failed round: nothing allocated, the 600 waits.
    assert_ok(env.deposit_rewards(600));
    let (r0, outcome) =
        env.run_round(feed, T0 + 600, &[a, b], &[Some(Reading::ok(35, ROOT_A)), Some(Reading::ok(35, ROOT_B))]);
    assert_eq!(outcome, Outcome::Failed { reason: FailReason::EvidenceDisagreement });
    assert_eq!(env.get::<Round>(&r0).reward_per_agreeing, 0);
    assert_eq!(env.get::<RewardPool>(&pool_address()).allocated, 0);
    // 301 more; round 1: A, B and C agree and take all 901 (300 each; 1 stays unallocated).
    assert_ok(env.deposit_rewards(301));
    let (r1, _) = env.run_round(feed, T0 + 1_200, &[a, b, c], &[ok, ok, ok]);
    assert_eq!(env.get::<Round>(&r1).reward_per_agreeing, 300);
    // 99 more; round 2: A and B agree, D commits and never reveals. (1 + 99) / 2 = 50 each.
    assert_ok(env.deposit_rewards(99));
    let (r2, _) = env.run_round(feed, T0 + 1_800, &[a, b, d], &[ok, ok, None]);
    assert_eq!(env.get::<Round>(&r2).reward_per_agreeing, 50);
    // 500 after both rounds: unallocated until the next Final round.
    assert_ok(env.deposit_rewards(500));

    let mut closing = vec![(r0, a), (r0, b), (r1, a), (r1, b), (r1, c), (r2, a), (r2, b), (r2, d)];
    if reverse_closing {
        closing.reverse();
    }
    for (round, v) in closing {
        assert_ok(env.try_close_commit(round, v.address));
    }
    // D's penalty went to the treasury, not to the pool.
    assert_eq!(env.balance(&treasury), PARAMS.slash_amount);
    assert_eq!(env.get::<Verifier>(&d.address).stake, STAKE - PARAMS.slash_amount);

    let before: Vec<u64> = vs.iter().map(|v| env.balance(&v.token)).collect();
    for v in [a, b, c] {
        assert_ok(env.claim_rewards(v));
        assert_err(env.claim_rewards(v), OracleError::NothingToClaim);
    }
    assert_err(env.claim_rewards(d), OracleError::NothingToClaim);
    let paid: Vec<u64> = vs.iter().zip(&before).map(|(v, b)| env.balance(&v.token) - b).collect();

    // Solvency: payouts + what is left (all unallocated) = deposits.
    let pool = env.get::<RewardPool>(&pool_address());
    assert_eq!((pool.allocated, pool.claimed), (0, paid.iter().sum()));
    assert_eq!(paid.iter().sum::<u64>() + env.balance(&vault), 600 + 301 + 99 + 500);
    assert_eq!(env.balance(&vault), 500);
    paid
}

#[test]
fn rewards_are_allocated_per_final_round_whatever_the_closing_order() {
    let expected = vec![300 + 50, 300 + 50, 300, 0];
    assert_eq!(reward_scenario(false), expected);
    assert_eq!(reward_scenario(true), expected);
}

#[test]
fn claims_go_only_to_the_verifier_authority_and_never_into_the_vault() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(2);
    let ok = Some(Reading::ok(35, ROOT_A));
    assert_ok(env.deposit_rewards(100));
    let (round, _) = env.run_round(feed, T0 + 600, &[&vs[0], &vs[1]], &[ok, ok]);
    assert_ok(env.try_close_commit(round, vs[0].address));
    let mut impostor = env.verifier();
    impostor.address = vs[0].address;
    assert_err(env.claim_rewards(&impostor), OracleError::NotVerifierAuthority);
    let vault = reward_vault_address(&env.mint);
    assert_anchor_err(
        env.claim_rewards_to(&vs[0], vault),
        anchor_lang::error::ErrorCode::ConstraintDuplicateMutableAccount,
    );
    assert_ok(env.claim_rewards(&vs[0]));
    assert_eq!(env.get::<Verifier>(&vs[0].address).claimed, 50);
}

#[test]
fn penalties_go_to_the_treasury_and_non_ok_reveals_are_neutral() {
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
        Some(Reading::failed(ReadingStatus::ViewMismatch, ROOT_B)), // saw another view: neither
    ];
    assert_ok(env.deposit_rewards(90));
    let (round, outcome) = env.run_round(feed, T0 + 600, &all, &readings);
    assert_eq!(outcome, Outcome::Final { value: 35, evidence_root: ROOT_A });
    assert_eq!(env.get::<Round>(&round).reward_per_agreeing, 30);

    // The penalty is the round's snapshot, not the config's current value.
    let admin = env.admin.insecure_clone();
    assert_ok(env.update_config(&admin, ConfigParams { slash_amount: 300, ..PARAMS }));
    for v in &vs {
        assert_ok(env.try_close_commit(round, v.address));
    }
    let state: Vec<Verifier> = vs.iter().map(|v| env.get::<Verifier>(&v.address)).collect();
    let summary: Vec<(u64, u64, u64, u64)> =
        state.iter().map(|v| (v.pending_rewards, v.slashes, v.slashed, v.stake)).collect();
    let cut = STAKE - PARAMS.slash_amount;
    assert_eq!(
        summary,
        vec![
            (30, 0, 0, STAKE),
            (30, 0, 0, STAKE),
            (30, 0, 0, STAKE),
            (0, 1, 100, cut),
            (0, 1, 100, cut),
            (0, 0, 0, STAKE)
        ]
    );
    assert!(state.iter().all(|v| v.rounds_served == 1 && v.open_commits == 0 && v.exposure == 0));
    let treasury = treasury_address(&env.mint);
    assert_eq!(env.balance(&treasury), 2 * PARAMS.slash_amount);
    assert_eq!(env.balance(&reward_vault_address(&env.mint)), 90);
    assert_eq!(env.balance(&stake_vault_address(&env.mint)), 6 * STAKE - 2 * PARAMS.slash_amount + PARAMS.feed_bond);

    // Only the config authority withdraws from the treasury, and not into the treasury itself.
    let destination = env.token_account(&admin.pubkey(), 0);
    let stranger = env.funded();
    assert_err(env.withdraw_treasury(&stranger, destination, 1), OracleError::NotConfigAuthority);
    assert_anchor_err(
        env.withdraw_treasury(&admin, treasury, 1),
        anchor_lang::error::ErrorCode::ConstraintDuplicateMutableAccount,
    );
    assert_ok(env.withdraw_treasury(&admin, destination, 2 * PARAMS.slash_amount));
    assert_eq!((env.balance(&destination), env.balance(&treasury)), (2 * PARAMS.slash_amount, 0));
}

#[test]
fn stake_must_cover_min_stake_plus_exposure() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let (result, _) = env.try_register_verifier(PARAMS.min_stake - 1);
    assert_err(result, OracleError::StakeBelowMinimum);
    // Enough for one open commit: min_stake + one penalty.
    let v = env.approved_verifier(PARAMS.min_stake + PARAMS.slash_amount);

    let r1 = env.open_round(feed, T0 + 600);
    let r2 = env.open_round(feed, T0 + 1_200);
    let (d1, d2) = (env.get::<Round>(&r1), env.get::<Round>(&r2));
    env.warp_to(d1.commit_start);
    assert_ok(env.try_commit(&v, r1, &Reading::ok(1, ROOT_A)));
    // While r1's commit is open, the stake stays at min_stake + exposure.
    assert_err(env.withdraw_stake(&v, 1), OracleError::InsufficientStake);
    env.warp_to(d2.commit_start);
    assert_eq!(env.get::<Verifier>(&v.address).exposure, PARAMS.slash_amount);
    assert_err(env.try_commit(&v, r2, &Reading::ok(1, ROOT_A)), OracleError::VerifierInactive);
    assert_ok(env.add_stake(&v, PARAMS.slash_amount));
    assert_ok(env.try_commit(&v, r2, &Reading::ok(1, ROOT_A)));
    assert_eq!(env.get::<Verifier>(&v.address).exposure, 2 * PARAMS.slash_amount);
}

#[test]
fn only_approved_verifiers_commit_and_revoked_ones_keep_what_they_earned() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let admin = env.admin.insecure_clone();
    let (result, pending) = env.try_register_verifier(STAKE);
    assert_ok(result);
    assert_eq!(env.get::<Verifier>(&pending.address).status, VerifierStatus::Pending);
    let v = env.verifier();
    let w = env.verifier();

    let r1 = env.open_round(feed, T0 + 600);
    let d1 = env.get::<Round>(&r1);
    env.warp_to(d1.commit_start);
    let reading = Reading::ok(35, ROOT_A);
    assert_err(env.try_commit(&pending, r1, &reading), OracleError::VerifierNotApproved);
    let stranger = env.funded();
    assert_err(env.approve_verifier(&stranger, pending.address), OracleError::NotConfigAuthority);
    assert_ok(env.approve_verifier(&admin, pending.address));
    for x in [&pending, &v] {
        assert_ok(env.try_commit(x, r1, &reading));
    }

    // Revoked mid-round: its commit still reveals and settles, and it keeps that reward.
    assert_err(env.revoke_verifier(&stranger, v.address), OracleError::NotConfigAuthority);
    assert_ok(env.revoke_verifier(&admin, v.address));
    assert_eq!(env.get::<Verifier>(&v.address).status, VerifierStatus::Revoked);
    env.warp_to(d1.commit_end);
    for x in [&pending, &v] {
        assert_ok(env.try_reveal(x, r1, &reading));
    }
    assert_ok(env.deposit_rewards(100));
    env.warp_to(d1.reveal_end);
    assert_ok(env.try_finalize(r1, &[&pending, &v]));
    assert_ok(env.try_close_commit(r1, v.address));
    assert_eq!(env.get::<Verifier>(&v.address).pending_rewards, 50);

    // It cannot commit again, so the next round's rewards go to the others.
    let r2 = env.open_round(feed, T0 + 1_200);
    let d2 = env.get::<Round>(&r2);
    env.warp_to(d2.commit_start);
    assert_err(env.try_commit(&v, r2, &reading), OracleError::VerifierNotApproved);
    for x in [&pending, &w] {
        assert_ok(env.try_commit(x, r2, &reading));
    }
    env.warp_to(d2.commit_end);
    for x in [&pending, &w] {
        assert_ok(env.try_reveal(x, r2, &reading));
    }
    assert_ok(env.deposit_rewards(100));
    env.warp_to(d2.reveal_end);
    assert_ok(env.try_finalize(r2, &[&pending, &w]));
    for x in [&pending, &w] {
        assert_ok(env.try_close_commit(r2, x.address));
    }
    assert_ok(env.claim_rewards(&v));
    assert_eq!(env.get::<Verifier>(&v.address).claimed, 50);
    assert_eq!(env.get::<Verifier>(&w.address).pending_rewards, 50);
}

#[test]
fn stake_moves_within_its_floor_and_the_operator_rotates() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(2);

    let round = env.open_round(feed, T0 + 600);
    let deadlines = env.get::<Round>(&round);
    env.warp_to(deadlines.commit_start);
    let reading = Reading::ok(35, ROOT_A);
    assert_ok(env.try_commit(&vs[0], round, &reading));
    assert_ok(env.try_commit(&vs[1], round, &reading));
    // With one commit open, the floor is min_stake + one penalty.
    let spare = STAKE - PARAMS.min_stake - PARAMS.slash_amount;
    assert_err(env.withdraw_stake(&vs[0], spare + 1), OracleError::InsufficientStake);
    assert_ok(env.withdraw_stake(&vs[0], spare));
    assert_ok(env.add_stake(&vs[0], spare));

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

    // No commit open: all of it can go.
    let before = env.balance(&vs[0].token);
    assert_err(env.withdraw_stake(&vs[0], STAKE + 1), OracleError::InsufficientStake);
    assert_ok(env.withdraw_stake(&vs[0], STAKE));
    assert_eq!(env.balance(&vs[0].token), before + STAKE);
    assert_eq!(env.get::<Verifier>(&vs[0].address).stake, 0);
}

#[test]
fn only_rewarded_feeds_earn_and_each_final_round_takes_allocation_bps() {
    let mut env = Env::new(ConfigParams { allocation_bps: 1_000, ..PARAMS });
    let (rewarded, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let (unvetted, _) = env.feed("fast", CADENCE, 300);
    let admin = env.admin.insecure_clone();
    assert_ok(env.set_feed_rewarded(&admin, unvetted, false));
    assert!(!env.get::<Feed>(&unvetted).rewarded);
    // Enough stake for five unsettled commits.
    let vs: Vec<TestVerifier> =
        (0..2).map(|_| env.approved_verifier(PARAMS.min_stake + 5 * PARAMS.slash_amount)).collect();
    let both: Vec<&TestVerifier> = vs.iter().collect();
    let ok = Some(Reading::ok(35, ROOT_A));
    let vault = reward_vault_address(&env.mint);

    // A round on a feed that is not rewarded, right after a deposit, takes nothing.
    assert_ok(env.deposit_rewards(10_000));
    let (r0, outcome) = env.run_round(unvetted, T0 + 900, &both, &[ok, ok]);
    assert!(matches!(outcome, Outcome::Final { .. }));
    assert_eq!(env.get::<Round>(&r0).reward_per_agreeing, 0);

    // Successive Final rounds of the rewarded feed each take 10% of what is still unallocated.
    let mut rounds = vec![];
    for k in 0..3 {
        let (round, _) = env.run_round(rewarded, T0 + 1_800 + k * 600, &both, &[ok, ok]);
        rounds.push(round);
    }
    let each: Vec<u64> = rounds.iter().map(|r| env.get::<Round>(r).reward_per_agreeing).collect();
    assert_eq!(each, vec![500, 450, 405]);
    // A round racing in right after a fresh deposit still takes at most 10% of the unallocated balance.
    let unallocated_before = env.balance(&vault) - env.get::<RewardPool>(&pool_address()).allocated;
    assert_ok(env.deposit_rewards(1_000_000));
    let (race, _) = env.run_round(rewarded, T0 + 3_600, &both, &[ok, ok]);
    let taken = 2 * env.get::<Round>(&race).reward_per_agreeing;
    assert!(taken as u128 * 10_000 <= (unallocated_before + 1_000_000) as u128 * 1_000);

    // Solvency: whatever is claimed, payouts + vault = deposits.
    for round in rounds.iter().chain([&r0, &race]) {
        for v in &vs {
            assert_ok(env.try_close_commit(*round, v.address));
        }
    }
    for v in &vs {
        assert_ok(env.claim_rewards(v));
    }
    let claimed = env.get::<RewardPool>(&pool_address()).claimed;
    assert_eq!(claimed, 2 * (500 + 450 + 405) + taken);
    assert_eq!(claimed + env.balance(&vault), 10_000 + 1_000_000);
    assert_eq!(env.get::<RewardPool>(&pool_address()).allocated, 0);
}

#[test]
fn a_zero_penalty_does_not_waive_min_stake() {
    let mut env = Env::new(ConfigParams { slash_amount: 0, ..PARAMS });
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let v = env.approved_verifier(PARAMS.min_stake);
    // No commit open: the verifier may leave entirely, and then cannot commit.
    assert_ok(env.withdraw_stake(&v, PARAMS.min_stake));
    let round = env.open_round(feed, T0 + 600);
    env.warp_to(env.get::<Round>(&round).commit_start);
    assert_err(env.try_commit(&v, round, &Reading::ok(1, ROOT_A)), OracleError::VerifierInactive);
    assert_ok(env.add_stake(&v, PARAMS.min_stake));
    assert_ok(env.try_commit(&v, round, &Reading::ok(1, ROOT_A)));
    // With a commit open (exposure 0), min_stake stays in place.
    assert_eq!(env.get::<Verifier>(&v.address).exposure, 0);
    assert_err(env.withdraw_stake(&v, 1), OracleError::InsufficientStake);
}
