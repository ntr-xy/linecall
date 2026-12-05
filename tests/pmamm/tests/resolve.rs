//! resolve: markets settle from the round they follow, roll forward through failed windows, and resolve NO after
//! `max_attempts` of them.

use anchor_lang::prelude::Pubkey;
use oracle::constants::{MIN_ROUND_RETENTION_SECS, OPEN_HORIZON_SECS};
use oracle::error::OracleError;
use oracle::state::{round_address, FailReason, Feed, Outcome, Round};
use pmamm::{AdapterError, MarketResolved, MarketRolled, MarketStatus, WindowFailure};
use pmamm_tests::*;
use solana_account::Account;

const ROOT: [u8; 32] = [0xaa; 32];

fn final_value(value: u64) -> Outcome {
    Outcome::Final { value, evidence_root: ROOT }
}

fn failed(reason: FailReason) -> Outcome {
    Outcome::Failed { reason }
}

/// The time after `round`'s reveals close, when the oracle could finalize it.
fn after_reveals(env: &Env, round: &Pubkey) -> i64 {
    env.account::<Round>(round).reveal_end + 1
}

fn opened(env: &mut Env, args: OpenArgs) {
    env.open_market(&args).unwrap();
    assert_eq!(env.market(args.market_id).status, MarketStatus::Unresolved);
}

#[test]
fn a_final_round_resolves_yes_exactly_when_the_value_is_more_than_k() {
    let mut env = Env::default();
    let args = env.open_args();
    opened(&mut env, OpenArgs { market_id: 1, threshold: K, ..args });
    opened(&mut env, OpenArgs { market_id: 2, threshold: K + 1, ..args });
    let round = env.round;
    env.clock_to(after_reveals(&env, &round));
    env.settle_round(&round, final_value(K + 1));

    for (market_id, outcome) in [(1, MarketStatus::Yes), (2, MarketStatus::No)] {
        let meta = env.resolve(market_id).unwrap();
        assert_eq!(env.market(market_id).status, outcome);
        assert_eq!(env.pm_amm_outcome(market_id), outcome);
        let [resolved] = env.events::<MarketResolved>(&meta).try_into().unwrap();
        assert_eq!(
            (resolved.window_start, resolved.attempts, resolved.outcome, resolved.value),
            (WINDOW_START, 1, outcome, Some(K + 1))
        );
    }
    assert_fails(env.resolve(1), &pmamm::ID, AdapterError::MarketResolved.into());
}

#[test]
fn a_market_rolls_forward_through_failed_and_never_opened_windows() {
    let mut env = Env::default();
    let args = env.open_args();
    opened(&mut env, args);
    let window = |n: i64| WINDOW_START + n * CADENCE as i64;

    // Nothing to resolve while the round is pending.
    let r0 = env.round;
    assert_fails(env.resolve(args.market_id), &pmamm::ID, AdapterError::RoundPending.into());

    // The window failed: follow the next one.
    env.clock_to(after_reveals(&env, &r0));
    env.settle_round(&r0, failed(FailReason::NoQuorum));
    let meta = env.resolve(args.market_id).unwrap();
    let [rolled] = env.events::<MarketRolled>(&meta).try_into().unwrap();
    assert_eq!(
        (rolled.failed_window_start, rolled.failure, rolled.window_start, rolled.attempts),
        (window(0), WindowFailure::Round { reason: FailReason::NoQuorum }, window(1), 2)
    );
    assert_eq!((env.market(args.market_id).window_start, env.market(args.market_id).attempts), (window(1), 2));
    assert_eq!(env.pm_amm_outcome(args.market_id), MarketStatus::Unresolved);

    // Window 1 has no round: wait until someone opens it. Once the window has started without one, the oracle opens
    // it as never opened.
    assert_fails(env.resolve(args.market_id), &pmamm::ID, AdapterError::RoundNotOpenedYet.into());
    env.clock_to(window(1) + 1);
    env.open_round(env.feed, window(1));
    let meta = env.resolve(args.market_id).unwrap();
    let [rolled] = env.events::<MarketRolled>(&meta).try_into().unwrap();
    let not_opened = WindowFailure::Round { reason: FailReason::NotOpened };
    assert_eq!((rolled.failure, rolled.window_start, rolled.attempts), (not_opened, window(2), 3));

    // Window 2 runs normally and decides the market.
    let r2 = env.open_round(env.feed, window(2));
    assert_fails(env.resolve(args.market_id), &pmamm::ID, AdapterError::RoundPending.into());
    env.clock_to(after_reveals(&env, &r2));
    env.settle_round(&r2, final_value(K + 10));
    let meta = env.resolve(args.market_id).unwrap();
    let [resolved] = env.events::<MarketResolved>(&meta).try_into().unwrap();
    assert_eq!((resolved.window_start, resolved.attempts, resolved.value), (window(2), 3, Some(K + 10)));
    assert_eq!(env.market(args.market_id).status, MarketStatus::Yes);
    assert_eq!(env.pm_amm_outcome(args.market_id), MarketStatus::Yes);
}

/// Three markets on the default feed whose first window failed, all now following window 1, which has no round.
fn three_markets_following_a_window_without_a_round(env: &mut Env) -> i64 {
    let args = env.open_args();
    for market_id in 1..=3 {
        opened(env, OpenArgs { market_id, ..args });
    }
    let r0 = env.round;
    env.clock_to(after_reveals(env, &r0));
    env.settle_round(&r0, failed(FailReason::MajorityNotOk));
    for market_id in 1..=3 {
        env.resolve(market_id).unwrap();
    }
    WINDOW_START + CADENCE as i64
}

#[test]
fn a_missing_round_counts_as_failed_only_between_the_oracle_s_open_and_retention_horizons() {
    let mut env = Env::default();
    let window1 = three_markets_following_a_window_without_a_round(&mut env);
    let (open, keep) = (window1 + OPEN_HORIZON_SECS as i64, window1 + MIN_ROUND_RETENTION_SECS as i64);
    let never_opened = |env: &mut Env, market_id| {
        let meta = env.resolve(market_id).unwrap();
        let [rolled] = env.events::<MarketRolled>(&meta).try_into().unwrap();
        assert_eq!(
            (rolled.failed_window_start, rolled.failure, rolled.window_start, rolled.attempts),
            (window1, WindowFailure::NeverOpened, window1 + CADENCE as i64, 3)
        );
    };

    // Anyone can still open window 1's round: wait.
    env.clock_to(open - 1);
    assert_fails(env.resolve(1), &pmamm::ID, AdapterError::RoundNotOpenedYet.into());
    // From the open horizon the oracle refuses, and no round of the window can have been closed yet: never opened.
    env.clock_to(open);
    assert_fails(env.try_open_round(env.feed, window1), &oracle::ID, OracleError::WindowExpired.into());
    never_opened(&mut env, 1);
    env.clock_to(keep - 1);
    never_opened(&mut env, 2);
    // From the retention horizon a missing round may have been closed: the market is not resolved from it.
    env.clock_to(keep);
    assert_fails(env.resolve(3), &pmamm::ID, AdapterError::RoundExpired.into());
    assert_eq!((env.market(3).window_start, env.market(3).attempts), (window1, 2));
}

#[test]
fn closing_a_decided_round_after_retention_cannot_change_a_stale_market_s_outcome() {
    // The reviewer's attack: nobody resolves within retention; someone closes the YES round, hoping the market reads
    // it as never opened and rolls on to a NO window.
    let mut env = Env::default();
    let args = env.open_args();
    opened(&mut env, args);
    let (r0, w1) = (env.round, WINDOW_START + CADENCE as i64);
    let r1 = env.open_round(env.feed, w1);
    env.clock_to(after_reveals(&env, &r1));
    env.settle_round(&r0, final_value(K + 20));
    env.settle_round(&r1, final_value(K - 10));

    let until = env.account::<Round>(&r0).retained_until().unwrap();
    env.clock_to(until - 1);
    assert_fails(env.try_close_round(r0), &oracle::ID, OracleError::RetentionNotOver.into());
    env.clock_to(until);
    env.try_close_round(r0).unwrap();
    assert_fails(env.resolve(args.market_id), &pmamm::ID, AdapterError::RoundExpired.into());
    assert_eq!(env.market(args.market_id).status, MarketStatus::Unresolved);
    assert_eq!(env.pm_amm_outcome(args.market_id), MarketStatus::Unresolved);
}

#[test]
fn a_round_measured_under_another_spec_is_a_failed_window() {
    let mut env = Env::default();
    let args = env.open_args();
    opened(&mut env, args);
    let (r0, w1) = (env.round, WINDOW_START + CADENCE as i64);
    env.clock_to(after_reveals(&env, &r0));
    env.settle_round(&r0, failed(FailReason::NoQuorum));
    env.resolve(args.market_id).unwrap();

    // The feed's custodian (the config authority: the feed is rewarded) changes the spec; window 1's round measures
    // under it and finalizes above K.
    env.update_feed_spec(env.feed, [8; 32]);
    let r1 = env.open_round(env.feed, w1);
    assert_eq!(env.account::<Round>(&r1).spec_hash, [8; 32]);
    env.clock_to(after_reveals(&env, &r1));
    env.settle_round(&r1, final_value(K + 20));
    let meta = env.resolve(args.market_id).unwrap();
    let [rolled] = env.events::<MarketRolled>(&meta).try_into().unwrap();
    assert_eq!((rolled.failed_window_start, rolled.failure, rolled.attempts), (w1, WindowFailure::SpecChanged, 3));
    assert_eq!(env.market(args.market_id).status, MarketStatus::Unresolved);
}

/// Rolls `market_id` through windows `from..` of `feed` (cadence `cadence`), each opened after it started (so
/// `Failed { NotOpened }`), until it resolves; returns the resolving transaction's event.
fn roll_through_not_opened_windows(env: &mut Env, market_id: u64, feed: Pubkey, cadence: i64) -> MarketResolved {
    loop {
        let window = env.market(market_id).window_start;
        env.clock_to(env.now().max(window + 1));
        env.open_round(feed, window);
        let meta = env.resolve(market_id).unwrap();
        if let Ok([resolved]) = <[MarketResolved; 1]>::try_from(env.events::<MarketResolved>(&meta)) {
            return resolved;
        }
        let [rolled] = env.events::<MarketRolled>(&meta).try_into().unwrap();
        assert_eq!(
            (rolled.failure, rolled.window_start),
            (WindowFailure::Round { reason: FailReason::NotOpened }, window + cadence)
        );
    }
}

#[test]
fn after_max_attempts_failed_windows_the_market_resolves_no() {
    let mut env = Env::default();
    // A 30-minute cadence: ceil(3 h / 30 min) = 6 windows, the fewest a market accepts.
    let feed = env.feed_with_history("slow", "SLOW", 1_800, 0, &HISTORY);
    let first = env.account::<Feed>(&feed).next_operating_window_after(NOW + 300).unwrap();
    let round = env.open_round(feed, first);
    let args = OpenArgs { feed, round, ..env.open_args() };
    opened(&mut env, args);
    assert_eq!(env.market(args.market_id).max_attempts, 6);

    env.clock_to(after_reveals(&env, &round));
    env.settle_round(&round, failed(FailReason::ValueSpread));
    env.resolve(args.market_id).unwrap();
    let resolved = roll_through_not_opened_windows(&mut env, args.market_id, feed, 1_800);
    assert_eq!(
        (resolved.window_start, resolved.attempts, resolved.outcome, resolved.value),
        (first + 5 * 1_800, 6, MarketStatus::No, None)
    );
    assert_eq!(env.market(args.market_id).status, MarketStatus::No);
    assert_eq!(env.pm_amm_outcome(args.market_id), MarketStatus::No);
}

#[test]
fn a_feed_retired_after_the_market_opened_rolls_it_to_no() {
    let mut env = Env::default();
    let args = env.open_args();
    opened(&mut env, args);
    env.retire_feed(env.feed);
    // The round already open still settles; every later window of a retired feed is opened as never opened.
    let r0 = env.round;
    env.clock_to(after_reveals(&env, &r0));
    env.settle_round(&r0, failed(FailReason::NoQuorum));
    env.resolve(args.market_id).unwrap();
    let feed = env.feed;
    let resolved = roll_through_not_opened_windows(&mut env, args.market_id, feed, CADENCE as i64);
    assert_eq!((resolved.attempts, resolved.outcome, resolved.value), (18, MarketStatus::No, None));
}

#[test]
fn resolve_reads_only_the_market_s_own_round_feed_and_pm_amm_market() {
    let mut env = Env::default();
    let args = env.open_args();
    opened(&mut env, args);
    opened(&mut env, OpenArgs { market_id: 8, ..args });
    let r0 = env.round;
    env.clock_to(after_reveals(&env, &r0));
    env.settle_round(&r0, final_value(K + 1));
    let keeper = env.keeper.insecure_clone();
    // Accounts: market 0, feed 1, round 2, authority 3, pm_amm_market 4, pm_amm_program 5.

    // Another window's round of the same feed.
    let mut ix = env.resolve_ix(args.market_id);
    ix.accounts[2].pubkey = round_address(&env.feed, WINDOW_START + CADENCE as i64);
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, AdapterError::WrongRound.into());
    // Another feed.
    let other = env.feed_with_history("other", "OTHR", CADENCE, 0, &HISTORY);
    let mut ix = env.resolve_ix(args.market_id);
    ix.accounts[1].pubkey = other;
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintHasOne.into());
    // Another market's pm-AMM market.
    let mut ix = env.resolve_ix(args.market_id);
    ix.accounts[4].pubkey = PmAccounts::new(8).market;
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintHasOne.into());
    // An existing round of another window, and a copy of the round elsewhere, both owned by the oracle: their stored
    // bumps do not give the market's round address.
    let r1 = env.open_round(env.feed, WINDOW_START + CADENCE as i64);
    let copy = Pubkey::new_unique();
    env.svm.set_account(copy, env.svm.get_account(&r0).unwrap()).unwrap();
    for wrong in [r1, copy] {
        let mut ix = env.resolve_ix(args.market_id);
        ix.accounts[2].pubkey = wrong;
        assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, AdapterError::WrongRound.into());
    }
    // The round itself, its stored bump changed: it no longer gives its address.
    let mut state: Round = env.account(&r0);
    let bump = state.bump;
    state.bump = bump.wrapping_sub(1);
    env.put_oracle_account(&r0, &state);
    assert_fails(env.resolve(args.market_id), &pmamm::ID, AdapterError::WrongRound.into());
    state.bump = bump;
    env.put_oracle_account(&r0, &state);
    // The round's address, holding bytes the oracle does not own.
    let genuine = env.svm.get_account(&r0).unwrap();
    env.svm.set_account(r0, Account { owner: pmamm::ID, ..genuine.clone() }).unwrap();
    assert_fails(env.resolve(args.market_id), &pmamm::ID, ErrorCode::AccountOwnedByWrongProgram.into());

    env.svm.set_account(r0, genuine).unwrap();
    env.resolve(args.market_id).unwrap();
    assert_eq!(env.market(args.market_id).status, MarketStatus::Yes);
}
