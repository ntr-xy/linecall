//! Operating hours: valid masks at registration, changed by the custodian only; rounds open only on operating
//! windows (missed or not), snapshot the next operating window, and only operating windows are recorded as failures;
//! a round already open in an hour that stops operating still settles.

use oracle::error::OracleError;
use oracle::events::{FeedHoursSet, FeedRegistered};
use oracle::schedule::ALL_HOURS;
use oracle::state::*;
use solana_signer::Signer;

use crate::common::*;

const H: i64 = 3_600;
const DAY: i64 = 86_400;

fn mask(hours: &[u32]) -> u32 {
    hours.iter().fold(0, |m, h| m | 1 << h)
}

#[test]
fn registration_takes_a_valid_hour_mask() {
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    let spec = tokyo_spec_hash();
    let register = |env: &mut Env, name: &str, hours| {
        let args = (CADENCE, 0, hours);
        env.try_register_feed_with_hours(&creator, name, "t", spec, args, tokyo_source(), creator.pubkey())
    };
    for bad in [0, 1 << 24, ALL_HOURS | 1 << 24, u32::MAX] {
        assert_err(register(&mut env, "bad", bad), OracleError::InvalidHours);
    }
    let daylight = (13..=23).fold(0, |m, h| m | 1 << h);
    let meta = assert_ok(register(&mut env, "jackson-hole", daylight));
    let registered = events::<FeedRegistered>(&meta);
    assert_eq!(registered.len(), 1);
    assert_eq!(registered[0].hours, daylight);
    assert_eq!(env.get::<Feed>(&feed_address("jackson-hole")).hours, daylight);
    assert_ok(register(&mut env, "every-hour", ALL_HOURS));
    assert_ok(register(&mut env, "one-hour", 1 << 23));
}

#[test]
fn set_feed_hours_is_the_custodian_s_and_follows_the_rewarded_handoff() {
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    assert_ok(env.try_register_feed(&creator, "tokyo-yasukuni", "tokyo", tokyo_spec_hash(), CADENCE, 0));
    let feed = feed_address("tokyo-yasukuni");
    let (admin, stranger) = (env.admin.insecure_clone(), env.funded());

    // Unrewarded: the creator's.
    assert_err(env.set_feed_hours(&admin, feed, mask(&[9])), OracleError::NotCustodian);
    assert_err(env.set_feed_hours(&stranger, feed, mask(&[9])), OracleError::NotCustodian);
    let meta = assert_ok(env.set_feed_hours(&creator, feed, mask(&[9])));
    let set = events::<FeedHoursSet>(&meta);
    assert_eq!(set.len(), 1);
    assert_eq!((set[0].feed, set[0].previous, set[0].hours), (feed, ALL_HOURS, mask(&[9])));
    assert_err(env.set_feed_hours(&creator, feed, mask(&[9])), OracleError::HoursUnchanged);
    for bad in [0, 1 << 24] {
        assert_err(env.set_feed_hours(&creator, feed, bad), OracleError::InvalidHours);
    }

    // Rewarded: the config authority's only, the creator's again once unrewarded.
    assert_ok(env.set_feed_rewarded(&admin, feed, true));
    assert_err(env.set_feed_hours(&creator, feed, mask(&[9, 10])), OracleError::NotCustodian);
    assert_ok(env.set_feed_hours(&admin, feed, mask(&[9, 10])));
    assert_ok(env.set_feed_rewarded(&admin, feed, false));
    assert_err(env.set_feed_hours(&admin, feed, ALL_HOURS), OracleError::NotCustodian);
    assert_ok(env.set_feed_hours(&creator, feed, ALL_HOURS));
    assert_eq!(env.get::<Feed>(&feed).hours, ALL_HOURS);

    // A retired feed's hours are frozen.
    let destination = env.token_account(&creator.pubkey(), 0);
    assert_ok(env.retire_feed(&creator, feed, destination));
    assert_err(env.set_feed_hours(&creator, feed, mask(&[9])), OracleError::FeedNotActive);
}

#[test]
fn open_round_refuses_a_window_outside_the_hours_whether_upcoming_missed_or_retired() {
    let mut env = Env::new(PARAMS);
    // T0 is 09:00Z: windows 09:00..09:50 operate, 10:00 does not.
    let (feed, creator) = env.feed_with_hours("tokyo-yasukuni", CADENCE, 0, mask(&[9]));
    assert_ok(env.try_open_round(feed, T0 + 600));
    assert_err(env.try_open_round(feed, T0 + H), OracleError::WindowOutsideHours);

    // Missed: an operating window that started is a failed round, a non-operating one is refused.
    env.warp_to(T0 + H + 300);
    let missed = env.open_round(feed, T0 + 3_000);
    assert_eq!(env.get::<Round>(&missed).outcome().unwrap(), Outcome::Failed { reason: FailReason::NotOpened });
    assert_err(env.try_open_round(feed, T0 + H), OracleError::WindowOutsideHours);
    assert_err(env.try_open_round(feed, T0 + H + 600), OracleError::WindowOutsideHours);

    // Retired: only operating windows get (already failed) rounds.
    let admin = env.admin.insecure_clone();
    let creator_token = env.token_account(&creator.pubkey(), 0);
    assert_ok(env.retire_feed(&admin, feed, creator_token));
    assert_err(env.try_open_round(feed, T0 + 2 * H), OracleError::WindowOutsideHours);
    env.warp_to(T0 + DAY - 600);
    let retired = env.open_round(feed, T0 + DAY + 600);
    assert_eq!(env.get::<Round>(&retired).outcome().unwrap(), Outcome::Failed { reason: FailReason::NotOpened });
}

#[test]
fn a_round_snapshots_the_next_operating_window() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed_with_hours("tokyo-yasukuni", CADENCE, 0, mask(&[9, 11]));
    let next = |env: &mut Env, w: i64| {
        let round = env.open_round(feed, w);
        env.get::<Round>(&round).next_window_start
    };
    assert_eq!(next(&mut env, T0 + 600), T0 + 1_200);
    // 09:50 → 11:00, over the non-operating 10:00 hour.
    assert_eq!(next(&mut env, T0 + 3_000), T0 + 2 * H);
    // 11:50 → 09:00 the next day.
    env.warp_to(T0 + 2 * H);
    assert_eq!(next(&mut env, T0 + 2 * H + 3_000), T0 + DAY);
    let f = env.get::<Feed>(&feed);
    assert_eq!(f.next_operating_window_after(T0 + 3_000).unwrap(), T0 + 2 * H);
    assert!(f.is_operating(T0) && !f.is_operating(T0 + H) && f.is_operating(T0 + 2 * H));
}

#[test]
fn only_operating_windows_count_as_failed_or_never_opened() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed_with_hours("tokyo-yasukuni", CADENCE, 0, mask(&[9]));
    // Past the open horizon of every 09:xx window, and before their retention horizon.
    let now = T0 + 7 * H;
    env.warp_to(now);
    let f = env.get::<Feed>(&feed);
    assert_eq!(missing_round(f.hours, T0 + 3_000, now), MissingRound::NeverOpened);
    for w in [T0 + H, T0 + 2 * H + 600, T0 + 6 * H] {
        assert_eq!(missing_round(f.hours, w, now), MissingRound::OutsideHours, "{w}");
    }
    assert_eq!(missing_round(f.hours, T0 + DAY, now), MissingRound::NotOpenedYet);
    // A missed operating window still opening is recorded as a failure; the others cannot be opened or counted.
    env.warp_to(T0 + H + 300);
    env.open_round(feed, T0 + 3_000);
    assert_err(env.try_open_round(feed, T0 + H), OracleError::WindowOutsideHours);
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.failures, f.histogram[9].failures, f.histogram[10].failures), (1, 1, 0));
    assert_eq!(f.rounds_opened, 1);
}

#[test]
fn a_round_open_in_an_hour_that_stops_operating_still_settles_and_is_recorded() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed_with_hours("tokyo-yasukuni", CADENCE, 0, ALL_HOURS);
    let vs = env.verifiers(2);
    let round = env.open_round(feed, T0 + 600);
    let admin = env.admin.insecure_clone();
    assert_ok(env.set_feed_hours(&admin, feed, ALL_HOURS & !mask(&[9, 11])));

    // No new 09:xx round, but the open one runs to the end and counts in hour 9.
    assert_err(env.try_open_round(feed, T0 + 1_200), OracleError::WindowOutsideHours);
    let r = env.get::<Round>(&round);
    assert_eq!(r.next_window_start, T0 + 1_200); // snapshotted at open, under the old hours
    let reading = Reading::ok(35, ROOT_A);
    env.warp_to(r.commit_start);
    for v in &vs {
        assert_ok(env.try_commit(v, round, &reading));
    }
    env.warp_to(r.commit_end);
    for v in &vs {
        assert_ok(env.try_reveal(v, round, &reading));
    }
    env.warp_to(r.reveal_end);
    assert_ok(env.try_finalize(round, &[&vs[0], &vs[1]]));
    assert!(matches!(env.get::<Round>(&round).outcome().unwrap(), Outcome::Final { value: 35, .. }));
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.clean_rounds, f.histogram[9].samples), (1, 1));
    // Rounds opened now snapshot the next operating window under the new hours: 10:50 → 12:00.
    let later = env.open_round(feed, T0 + 2 * H - 600);
    assert_eq!(env.get::<Round>(&later).next_window_start, T0 + 3 * H);
}

#[test]
fn a_cadence_that_never_reaches_an_operating_window_is_refused_not_searched_forever() {
    let mut env = Env::new(PARAMS);
    // Daily at 08:00 with only 09:00 operating: every window is outside the hours.
    let (daily, _) = env.feed_with_hours("daily", 86_400, (T0 - H).rem_euclid(DAY) as u32, mask(&[9]));
    assert_err(env.try_open_round(daily, T0 + DAY - H), OracleError::WindowOutsideHours);
    let f = env.get::<Feed>(&daily);
    assert_err_anchor(f.next_operating_window_after(T0), OracleError::NoOperatingWindow);

    // A cadence one second short of a day, with a window at 10:00:00 and only hour 10 operating: the following
    // windows drift to 09:59:59, 09:59:58, … and come back to hour 10 only after ~23 hours' worth of days, beyond the
    // search horizon (a day plus a cadence). The window itself operates, but has no next operating window: refused.
    let cadence = 86_399u32;
    let w = T0 + H;
    let (drifting, _) = env.feed_with_hours("drifting", cadence, w.rem_euclid(cadence as i64) as u32, mask(&[10]));
    assert!(env.get::<Feed>(&drifting).is_operating(w));
    assert_err(env.try_open_round(drifting, w), OracleError::NoOperatingWindow);
    // Missed, it is refused too: it has no next window to point at.
    env.warp_to(w + 1);
    assert_err(env.try_open_round(drifting, w), OracleError::NoOperatingWindow);
}

/// Asserts that an in-program `Result` failed with this oracle error.
#[track_caller]
fn assert_err_anchor<T: std::fmt::Debug>(result: anchor_lang::Result<T>, expected: OracleError) {
    assert_eq!(result.unwrap_err(), anchor_lang::error!(expected));
}
