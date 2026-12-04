//! Operating hours and the opening price: markets roll over failed windows to the feed's next operating window, a
//! change of hours cannot strand a market or keep it open past `max_attempts`, and the opening price uses the hour's
//! dispersion ratio shrunk toward the feed's pooled ratio.

use anchor_lang::prelude::Pubkey;
use oracle::constants::OPEN_HORIZON_SECS;
use oracle::error::OracleError;
use oracle::histogram::shrink_toward_half_bps;
use oracle::odds::OPENING_PRIOR_SAMPLES;
use oracle::schedule::ALL_HOURS;
use oracle::state::{hour_of_day, FailReason, Feed, Outcome, Round};
use pmamm::{MarketOpened, MarketResolved, MarketRolled, MarketStatus, WindowFailure};
use pmamm_tests::*;

const H: i64 = 3_600;
/// 14:00Z on the harness's day (`NOW` is 14:10Z).
const HOUR_14: i64 = NOW - 600;

fn mask(hours: &[u32]) -> u32 {
    hours.iter().fold(0, |m, h| m | 1 << h)
}

fn after_reveals(env: &Env, round: &Pubkey) -> i64 {
    env.account::<Round>(round).reveal_end + 1
}

/// A rewarded feed with `HISTORY` in every hour, operating in `hours`.
fn feed_with_hours(env: &mut Env, name: &str, hours: u32) -> Pubkey {
    let feed = env.register_feed_with_hours(name, "DAY", CADENCE, 0, hours);
    env.set_feed_rewarded(feed, true);
    env.record_history(feed, &HISTORY);
    feed
}

fn open_on(env: &mut Env, market_id: u64, feed: Pubkey, round: Pubkey) {
    env.open_market(&OpenArgs { market_id, threshold: K, feed, round }).unwrap();
}

fn rolled(env: &Env, meta: &TransactionMetadata) -> MarketRolled {
    let [rolled] = env.events::<MarketRolled>(meta).try_into().unwrap();
    rolled
}

#[test]
fn a_failed_window_rolls_the_market_to_the_feed_s_next_operating_window() {
    let mut env = Env::default();
    // Operating 14:00–14:59 and 16:00–16:59.
    let hours = mask(&[14, 16]);

    // Market 11 follows the 14:50 round of feed A; market 12 the 14:40 round of feed B, whose 14:50 never opens.
    let (feed_a, feed_b) = (feed_with_hours(&mut env, "day-a", hours), feed_with_hours(&mut env, "day-b", hours));
    let r50 = env.open_round(feed_a, HOUR_14 + 3_000);
    let r40 = env.open_round(feed_b, HOUR_14 + 2_400);
    open_on(&mut env, 11, feed_a, r50);
    open_on(&mut env, 12, feed_b, r40);
    env.clock_to(after_reveals(&env, &r50));
    env.settle_round(&r50, Outcome::Failed { reason: FailReason::NoQuorum });
    env.settle_round(&r40, Outcome::Failed { reason: FailReason::MajorityNotOk });

    // Through the round's snapshot: the 14:50 round points over 15:xx at 16:00.
    assert_eq!(env.account::<Round>(&r50).next_window_start, HOUR_14 + 2 * H);
    let meta = env.resolve(11).unwrap();
    let r = rolled(&env, &meta);
    assert_eq!(
        (r.failed_window_start, r.failure, r.window_start, r.attempts),
        (HOUR_14 + 3_000, WindowFailure::Round { reason: FailReason::NoQuorum }, HOUR_14 + 2 * H, 2)
    );

    // Through the feed's hours, for a window that never had a round: 14:50 never opened → 16:00.
    let meta = env.resolve(12).unwrap();
    assert_eq!(rolled(&env, &meta).window_start, HOUR_14 + 3_000);
    env.clock_to(HOUR_14 + 3_000 + OPEN_HORIZON_SECS as i64);
    assert_fails(env.try_open_round(feed_b, HOUR_14 + 3_000), &oracle::ID, OracleError::WindowExpired.into());
    let meta = env.resolve(12).unwrap();
    let r = rolled(&env, &meta);
    assert_eq!(
        (r.failed_window_start, r.failure, r.window_start, r.attempts),
        (HOUR_14 + 3_000, WindowFailure::NeverOpened, HOUR_14 + 2 * H, 3)
    );
}

#[test]
fn a_round_open_in_an_hour_that_stops_operating_still_decides_the_market() {
    let mut env = Env::default();
    let args = env.open_args();
    env.open_market(&args).unwrap();
    let (feed, round) = (env.feed, env.round);
    env.set_feed_hours(feed, ALL_HOURS & !mask(&[14]));
    env.clock_to(after_reveals(&env, &round));
    env.settle_round(&round, Outcome::Final { value: K + 1, evidence_root: [0xaa; 32] });
    let meta = env.resolve(args.market_id).unwrap();
    let [resolved] = env.events::<MarketResolved>(&meta).try_into().unwrap();
    assert_eq!(
        (resolved.window_start, resolved.outcome, resolved.value),
        (WINDOW_START, MarketStatus::Yes, Some(K + 1))
    );
}

#[test]
fn a_followed_window_whose_hour_stops_operating_is_a_failed_window_and_the_market_moves_on() {
    let mut env = Env::default();
    let args = env.open_args();
    env.open_market(&args).unwrap();
    let (feed, r0) = (env.feed, env.round);
    env.clock_to(after_reveals(&env, &r0));
    env.settle_round(&r0, Outcome::Failed { reason: FailReason::NoQuorum });
    env.resolve(args.market_id).unwrap();
    let w1 = WINDOW_START + CADENCE as i64; // 14:30, no round yet
    assert_eq!(env.market(args.market_id).window_start, w1);

    // The custodian stops hour 14 before 14:30 has a round: the oracle will not open it, so once 14:30 has started
    // the market does not wait for it. It counts as a failed window and the market follows the next operating window,
    // 15:00.
    env.set_feed_hours(feed, ALL_HOURS & !mask(&[14]));
    assert_fails(env.try_open_round(feed, w1), &oracle::ID, OracleError::WindowOutsideHours.into());
    env.clock_to(w1);
    let meta = env.resolve(args.market_id).unwrap();
    let r = rolled(&env, &meta);
    assert_eq!(
        (r.failed_window_start, r.failure, r.window_start, r.attempts),
        (w1, WindowFailure::OutsideHours, HOUR_14 + H, 3)
    );

    // Hour 14 back: nothing changes for the market, which follows 15:00, and is decided there.
    env.set_feed_hours(feed, ALL_HOURS);
    let r1500 = env.open_round(feed, HOUR_14 + H);
    env.clock_to(after_reveals(&env, &r1500));
    env.settle_round(&r1500, Outcome::Final { value: K - 1, evidence_root: [0xaa; 32] });
    let meta = env.resolve(args.market_id).unwrap();
    let [resolved] = env.events::<MarketResolved>(&meta).try_into().unwrap();
    assert_eq!((resolved.window_start, resolved.attempts, resolved.outcome), (HOUR_14 + H, 3, MarketStatus::No));
}

#[test]
fn toggling_hours_cannot_keep_a_market_open_past_max_attempts() {
    // The custodian keeps taking out the hour of whatever window the market follows: each such window is a failed
    // one once it has started, so the market still ends, NO, after max_attempts windows, each attempt at its window.
    let mut env = Env::default();
    let args = env.open_args();
    env.open_market(&args).unwrap();
    let (feed, r0) = (env.feed, env.round);
    env.clock_to(after_reveals(&env, &r0));
    env.settle_round(&r0, Outcome::Failed { reason: FailReason::NoQuorum });
    env.resolve(args.market_id).unwrap();
    let max_attempts = env.market(args.market_id).max_attempts;
    assert_eq!(max_attempts, 18);
    loop {
        let market = env.market(args.market_id);
        env.set_feed_hours(feed, ALL_HOURS & !(1 << hour_of_day(market.window_start)));
        env.clock_to(market.window_start.max(env.now()));
        let meta = env.resolve(args.market_id).unwrap();
        if let Ok([resolved]) = <[MarketResolved; 1]>::try_from(env.events::<MarketResolved>(&meta)) {
            assert_eq!((resolved.attempts, resolved.outcome, resolved.value), (max_attempts, MarketStatus::No, None));
            break;
        }
        let r = rolled(&env, &meta);
        assert_eq!(r.failure, WindowFailure::OutsideHours);
        // The next operating window: the first of the next hour.
        assert_eq!(r.window_start, market.window_start - market.window_start.rem_euclid(H) + H);
    }
    assert_eq!(env.pm_amm_outcome(args.market_id), MarketStatus::No);
    // No faster than the windows occur: the 18th window followed, and resolved at its start, is 06:00 the next day.
    assert_eq!(env.now(), HOUR_14 + 16 * H);
}

#[test]
fn a_window_taken_out_of_the_hours_before_it_starts_costs_no_attempt() {
    let mut env = Env::default();
    let args = env.open_args();
    env.open_market(&args).unwrap();
    let (feed, r0) = (env.feed, env.round);
    env.clock_to(after_reveals(&env, &r0));
    env.settle_round(&r0, Outcome::Failed { reason: FailReason::NoQuorum });
    env.resolve(args.market_id).unwrap();
    let w1 = WINDOW_START + CADENCE as i64; // 14:30, no round yet
    let before = env.market(args.market_id);
    assert_eq!((before.window_start, before.attempts), (w1, 2));

    // The custodian takes hour 14 out at 14:25, and anyone resolves at once, again and again: before 14:30 starts the
    // hours may come back, so the market waits; no attempt is spent.
    env.set_feed_hours(feed, ALL_HOURS & !mask(&[14]));
    for now in [env.now(), w1 - 1] {
        env.clock_to(now);
        assert_fails(env.resolve(args.market_id), &pmamm::ID, pmamm::AdapterError::RoundNotOpenedYet.into());
    }
    let after = env.market(args.market_id);
    assert_eq!((after.window_start, after.attempts), (w1, 2));

    // The hour comes back before 14:30: its round opens as usual and decides the market.
    env.set_feed_hours(feed, ALL_HOURS);
    let r1 = env.open_round(feed, w1);
    env.clock_to(after_reveals(&env, &r1));
    env.settle_round(&r1, Outcome::Final { value: K + 1, evidence_root: [0xaa; 32] });
    let meta = env.resolve(args.market_id).unwrap();
    let [resolved] = env.events::<MarketResolved>(&meta).try_into().unwrap();
    assert_eq!((resolved.window_start, resolved.attempts, resolved.outcome), (w1, 2, MarketStatus::Yes));
}

#[test]
fn open_market_prices_with_the_hour_s_dispersion_ratio_shrunk_toward_the_pool() {
    // Hour 14 has three wild samples [0, 100, 200]; the other 23 hours are calm, [95, 100, 105].
    let mut env = Env::default();
    let feed = env.register_feed("wild", "WILD", CADENCE, 0);
    env.set_feed_rewarded(feed, true);
    for hour in (0..24).filter(|&h| h != 14) {
        env.record_hour(feed, hour, &[95, 100, 105]);
    }
    env.record_hour(feed, 14, &[0, 100, 200]);
    let round = env.open_round(feed, WINDOW_START);

    // By hand (oracle::histogram and oracle::odds tests): P(> 150) is 1113 bps with the ratio shrunk toward the pool
    // (variance 1685.8 instead of the hour's own 6666.7), 2685 with the hour's own; 3 samples weigh 3/15, so the
    // market opens at 5000 − 3887·0.2 = 4223 bps, not 4537.
    let state: Feed = env.account(&feed);
    let own = state.hour_stats(WINDOW_START).exceed_probability_bps(150, None).unwrap();
    assert_eq!(shrink_toward_half_bps(own, 3, OPENING_PRIOR_SAMPLES), 4_537);
    let meta = env.open_market(&OpenArgs { market_id: 21, threshold: 150, feed, round }).unwrap();
    let [opened] = env.events::<MarketOpened>(&meta).try_into().unwrap();
    assert_eq!(opened.initial_price_bps, 4_223);
    let market: pm_amm::accounts::Market = env.account(&PmAccounts::new(21).market);
    assert_eq!(market.initial_price_bps, 4_223);

    // P(> 200) is 76 bps with the shrunk ratio: history decides it, so no market (with the hour's own variance it
    // would have been 1097 bps).
    let refused = env.open_market(&OpenArgs { market_id: 22, threshold: 200, feed, round });
    assert_fails(refused, &pmamm::ID, OracleError::IneligibleThreshold.into());
}

/// Most compute open_market may take on a feed with every hour of the day recorded (measured 174 291 CU: pm-AMM's
/// initialize_market and Metaplex take ~150 000, pooling 24 hours' dispersion ratios ~20 000, the MarketOpened event
/// self-CPI ~3 200). Pooling twice would exceed it. Above the 200 000 CU default a keeper must request a limit.
const OPEN_MARKET_MAX_CU: u64 = 180_000;

#[test]
fn open_market_pools_a_full_day_of_history_once_within_its_compute_bound() {
    let mut env = Env::default();
    let feed = env.register_feed("rich", "RICH", CADENCE, 0);
    env.set_feed_rewarded(feed, true);
    for hour in 0..24 {
        let values: Vec<u64> = (0..40).map(|i| 30 + (i * 7 + hour as u64 * 3) % 50).collect();
        env.record_hour(feed, hour, &values);
    }
    let round = env.open_round(feed, WINDOW_START);
    let meta = env.open_market(&OpenArgs { market_id: 31, threshold: 55, feed, round }).unwrap();
    assert!(meta.compute_units_consumed <= OPEN_MARKET_MAX_CU, "{} CU", meta.compute_units_consumed);
}
