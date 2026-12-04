//! Operating hours: valid masks at registration, changed by the custodian only; rounds open only on operating
//! windows (missed or not), snapshot the next operating window, and only operating windows are recorded as failures;
//! a change of hours starts a new stats epoch, and a round already open in an hour that stops operating still settles,
//! unrecorded.

use oracle::error::OracleError;
use oracle::events::{FeedHoursSet, FeedRegistered, FeedStatsEpochStarted, RoundFinalized};
use oracle::odds::FeedPricing;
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
    let registered = env.events::<FeedRegistered>(&meta);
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
    let set = env.events::<FeedHoursSet>(&meta);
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
fn a_round_open_in_an_hour_that_stops_operating_still_settles_unrecorded() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed_with_hours("tokyo-yasukuni", CADENCE, 0, ALL_HOURS);
    let vs = env.verifiers(2);
    let round = env.open_round(feed, T0 + 600);
    let admin = env.admin.insecure_clone();
    let meta = assert_ok(env.set_feed_hours(&admin, feed, ALL_HOURS & !mask(&[9, 11])));
    assert_eq!(env.one::<FeedStatsEpochStarted>(&meta).stats_epoch, 2);

    // No new 09:xx round, but the open one, of epoch 1, runs to the end; the feed's epoch-2 history does not record it.
    assert_err(env.try_open_round(feed, T0 + 1_200), OracleError::WindowOutsideHours);
    let r = env.get::<Round>(&round);
    assert_eq!(r.next_window_start, T0 + 1_200); // snapshotted at open, under the old hours
    assert_eq!(r.stats_epoch, 1);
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
    let meta = assert_ok(env.try_finalize(round, &[&vs[0], &vs[1]]));
    assert!(!env.one::<RoundFinalized>(&meta).recorded);
    assert!(matches!(env.get::<Round>(&round).outcome().unwrap(), Outcome::Final { value: 35, .. }));
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.stats_epoch, f.clean_rounds, f.failures, f.histogram[9].samples), (2, 0, 0, 0));
    // Rounds opened now snapshot the next operating window under the new hours (10:50 → 12:00), and the new epoch.
    let later = env.open_round(feed, T0 + 2 * H - 600);
    let l = env.get::<Round>(&later);
    assert_eq!((l.next_window_start, l.stats_epoch), (T0 + 3 * H, 2));
}

#[test]
fn an_outage_cannot_be_hidden_by_taking_its_hour_out() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed_with_hours("tokyo-yasukuni", CADENCE, 0, ALL_HOURS);
    // A day of clean history, four rounds an hour (fixture, through the oracle's own Feed::record_value): eligible.
    let mut f = env.get::<Feed>(&feed);
    for hour in 0..24 {
        for v in [35, 57, 41, 47] {
            f.record_value(T0 - DAY + hour * H, v).unwrap();
        }
    }
    env.put(feed, &f);
    assert!(FeedPricing::of(&f).check_eligible(T0 + 2 * H, 45).is_ok());

    // The feed is down from 09:00. Before any 09:xx window is opened as never opened (a failure), the custodian takes
    // hour 9 out: those windows can no longer be opened, so they would never count. But the change starts a new stats
    // epoch: the clean history goes with them, and the feed must earn its eligibility again.
    env.warp_to(T0 + H + 300);
    let admin = env.admin.insecure_clone();
    assert_ok(env.set_feed_hours(&admin, feed, ALL_HOURS & !mask(&[9])));
    assert_err(env.try_open_round(feed, T0), OracleError::WindowOutsideHours);
    // And back: another epoch, still nothing to show.
    assert_ok(env.set_feed_hours(&admin, feed, ALL_HOURS));
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.stats_epoch, f.clean_rounds, f.failures), (3, 0, 0));
    assert_eq!(f.histogram, [HourStats::default(); 24]);
    let refused = FeedPricing::of(&f).check_eligible(T0 + 2 * H, 45).unwrap_err();
    assert_eq!(refused, anchor_lang::error!(OracleError::IneligibleFeedHistory));
    // A window of the restored hour still within the open horizon is a failure of the new epoch.
    env.open_round(feed, T0 + 3_000);
    assert_eq!(env.get::<Feed>(&feed).failures, 1);
}

#[test]
fn a_cadence_above_an_hour_must_operate_every_hour() {
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    let register = |env: &mut Env, name: &str, cadence: u32, offset: u32, hours| {
        let args = (cadence, offset, hours);
        env.try_register_feed_with_hours(&creator, name, "t", tokyo_spec_hash(), args, tokyo_source(), creator.pubkey())
    };
    // Daily at 08:00 with only 09:00 operating would never operate; a cadence one second short of a day with only
    // hour 10 would come back to it after ~23 hours' worth of days. Neither can be registered, nor can any cadence
    // above an hour that skips an hour.
    let (daily_eight, drifting) = ((T0 - H).rem_euclid(DAY) as u32, ((T0 + H) % 86_399) as u32);
    assert_err(register(&mut env, "daily", 86_400, daily_eight, mask(&[9])), OracleError::HoursNeedHourlyCadence);
    assert_err(register(&mut env, "drifting", 86_399, drifting, mask(&[10])), OracleError::HoursNeedHourlyCadence);
    assert_err(register(&mut env, "slow", 3_601, 0, ALL_HOURS & !1), OracleError::HoursNeedHourlyCadence);
    assert_ok(register(&mut env, "hourly", 3_600, 0, mask(&[9])));
    assert_ok(register(&mut env, "daily", 86_400, daily_eight, ALL_HOURS));

    // Nor can a change of hours take one out.
    let daily = feed_address("daily");
    assert_err(env.set_feed_hours(&creator, daily, mask(&[9])), OracleError::HoursNeedHourlyCadence);
    assert_eq!(env.get::<Feed>(&daily).hours, ALL_HOURS);
    let f = env.get::<Feed>(&daily);
    assert_eq!(f.next_operating_window_after(T0).unwrap(), T0 + DAY - H);

    // The search behind it stays bounded: under hours that never reach an operating window it refuses.
    let mut never = env.get::<Feed>(&daily);
    never.hours = mask(&[9]);
    assert_err_anchor(never.next_operating_window_after(T0), OracleError::NoOperatingWindow);
}

/// Asserts that an in-program `Result` failed with this oracle error.
#[track_caller]
fn assert_err_anchor<T: std::fmt::Debug>(result: anchor_lang::Result<T>, expected: OracleError) {
    assert_eq!(result.unwrap_err(), anchor_lang::error!(expected));
}
