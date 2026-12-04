//! resolve: markets settle from the round they follow, roll forward through failed windows, and resolve NO after
//! `max_attempts` of them.

use anchor_lang::prelude::Pubkey;
use oracle::constants::MIN_ROUND_RETENTION_SECS;
use oracle::error::OracleError;
use oracle::state::{round_address, FailReason, Feed, Outcome, Round};
use pmamm::{AdapterError, MarketResolved, MarketRolled, MarketStatus};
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
        let [resolved] = events::<MarketResolved>(&meta).try_into().unwrap();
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
    let [rolled] = events::<MarketRolled>(&meta).try_into().unwrap();
    assert_eq!(
        (rolled.failed_window_start, rolled.reason, rolled.window_start, rolled.attempts),
        (window(0), Some(FailReason::NoQuorum), window(1), 2)
    );
    assert_eq!((env.market(args.market_id).window_start, env.market(args.market_id).attempts), (window(1), 2));
    assert_eq!(env.pm_amm_outcome(args.market_id), MarketStatus::Unresolved);

    // Window 1 has no round: wait until someone opens it. Once the window has started without one, the oracle opens
    // it as never opened.
    assert_fails(env.resolve(args.market_id), &pmamm::ID, AdapterError::RoundNotOpenedYet.into());
    env.clock_to(window(1) + 1);
    env.open_round(env.feed, window(1));
    let meta = env.resolve(args.market_id).unwrap();
    let [rolled] = events::<MarketRolled>(&meta).try_into().unwrap();
    assert_eq!((rolled.reason, rolled.window_start, rolled.attempts), (Some(FailReason::NotOpened), window(2), 3));

    // Window 2 runs normally and decides the market.
    let r2 = env.open_round(env.feed, window(2));
    assert_fails(env.resolve(args.market_id), &pmamm::ID, AdapterError::RoundPending.into());
    env.clock_to(after_reveals(&env, &r2));
    env.settle_round(&r2, final_value(K + 10));
    let meta = env.resolve(args.market_id).unwrap();
    let [resolved] = events::<MarketResolved>(&meta).try_into().unwrap();
    assert_eq!((resolved.window_start, resolved.attempts, resolved.value), (window(2), 3, Some(K + 10)));
    assert_eq!(env.market(args.market_id).status, MarketStatus::Yes);
    assert_eq!(env.pm_amm_outcome(args.market_id), MarketStatus::Yes);
}

#[test]
fn a_window_whose_round_can_no_longer_be_opened_counts_as_failed() {
    let mut env = Env::default();
    let args = env.open_args();
    opened(&mut env, args);
    let r0 = env.round;
    env.clock_to(after_reveals(&env, &r0));
    env.settle_round(&r0, failed(FailReason::MajorityNotOk));
    env.resolve(args.market_id).unwrap();
    let window1 = WINDOW_START + CADENCE as i64;

    // Until MIN_ROUND_RETENTION_SECS after its start, anyone can still open window 1's round.
    let expiry = window1 + MIN_ROUND_RETENTION_SECS as i64;
    env.clock_to(expiry - 1);
    assert_fails(env.resolve(args.market_id), &pmamm::ID, AdapterError::RoundNotOpenedYet.into());
    // From then on the oracle refuses, so the window can never have a round: it failed.
    env.clock_to(expiry);
    assert_fails(env.try_open_round(env.feed, window1), &oracle::ID, OracleError::WindowExpired.into());
    let meta = env.resolve(args.market_id).unwrap();
    let [rolled] = events::<MarketRolled>(&meta).try_into().unwrap();
    assert_eq!(
        (rolled.failed_window_start, rolled.reason, rolled.window_start, rolled.attempts),
        (window1, None, window1 + CADENCE as i64, 3)
    );
}

#[test]
fn after_max_attempts_failed_windows_the_market_resolves_no() {
    let mut env = Env::default();
    // A 4000 s cadence: ceil(3 h / 4000 s) = 3 windows.
    let feed = env.feed_with_history("slow", "SLOW", 4_000, 0, &HISTORY);
    let first = env.account::<Feed>(&feed).next_window_after(NOW + 300);
    let window = |n: i64| first + n * 4_000;
    let round = env.open_round(feed, first);
    let args = OpenArgs { feed, round, ..env.open_args() };
    opened(&mut env, args);
    assert_eq!(env.market(args.market_id).max_attempts, 3);

    env.clock_to(after_reveals(&env, &round));
    env.settle_round(&round, failed(FailReason::ValueSpread));
    env.resolve(args.market_id).unwrap();
    for n in 1..=2 {
        env.clock_to(window(n) + 1);
        env.open_round(feed, window(n));
        let meta = env.resolve(args.market_id).unwrap();
        if n == 1 {
            assert_eq!(env.market(args.market_id).attempts, 3);
            assert!(events::<MarketResolved>(&meta).is_empty());
        } else {
            let [resolved] = events::<MarketResolved>(&meta).try_into().unwrap();
            assert_eq!(
                (resolved.window_start, resolved.attempts, resolved.outcome, resolved.value),
                (window(2), 3, MarketStatus::No, None)
            );
        }
    }
    assert_eq!(env.market(args.market_id).status, MarketStatus::No);
    assert_eq!(env.pm_amm_outcome(args.market_id), MarketStatus::No);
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
    // The round's address, holding bytes the oracle does not own.
    let genuine = env.svm.get_account(&r0).unwrap();
    env.svm.set_account(r0, Account { owner: pmamm::ID, ..genuine.clone() }).unwrap();
    assert_fails(env.resolve(args.market_id), &pmamm::ID, ErrorCode::AccountOwnedByWrongProgram.into());

    env.svm.set_account(r0, genuine).unwrap();
    env.resolve(args.market_id).unwrap();
    assert_eq!(env.market(args.market_id).status, MarketStatus::Yes);
}
