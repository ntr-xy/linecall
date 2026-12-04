//! What a binary market "value > threshold" on a feed window may open at, and whether it may open at all. The
//! oracle knows nothing about markets; these are the single owner of the rule that market programs apply, as pure
//! functions over a `Feed` they read directly.

use core::num::NonZeroU32;

use anchor_lang::prelude::*;

use crate::constants::{HOURS_PER_DAY, MAX_VALUE, SECONDS_PER_HOUR};
use crate::error::OracleError;
use crate::histogram::shrink_toward_half_bps;
use crate::state::{hour_of_day, Feed, FeedStatus};

/// Samples at which an hour's history weighs half in the opening price (two days at a 10-minute cadence).
pub const OPENING_PRIOR_SAMPLES: NonZeroU32 = match NonZeroU32::new(12) {
    Some(n) => n,
    None => unreachable!(),
};
/// pm-AMM's price bounds.
pub const MIN_PRICE_BPS: u16 = 100;
pub const MAX_PRICE_BPS: u16 = 9_900;
/// Eligibility: rounds the feed must have finalized with a value, ever.
pub const MIN_CLEAN_ROUNDS: u64 = 12;
/// Eligibility: finalized samples in the window's hour of day.
pub const MIN_HOUR_SAMPLES: u32 = 3;
/// Eligibility: floor on the hour's mean value.
pub const MIN_EXPECTED_VALUE: u64 = 10;
/// Eligibility: ceiling on the share of rounds that failed (`HourStats::failure_rate_bps`), in every hour of day a
/// market can follow (`span_secs` of [`check_eligible`]). A market that rolls over failed windows and resolves NO
/// after enough of them (the pm-AMM adapter) prices only "value > K" when failures are rare in the hours it can
/// reach: then several consecutive failures are improbable unless the feed's history stops describing it (an
/// outage), which is the disclosed NO.
pub const MAX_FAILURE_RATE_BPS: u16 = 1_000;
/// Eligibility: rounds (finalized or failed) each of those hours must have recorded for its failure rate to count.
pub const MIN_FAILURE_SAMPLES: u32 = 10;

/// Opening price of "value > `threshold`" for the window at `window_start`, in basis points: the hour of day's
/// [`exceed_probability_bps`](crate::state::HourStats::exceed_probability_bps), shrunk toward 50% with
/// [`OPENING_PRIOR_SAMPLES`], clamped to `MIN_PRICE_BPS..=MAX_PRICE_BPS`. An hour without samples opens at 50%.
pub fn opening_price_bps(feed: &Feed, window_start: i64, threshold: u64) -> u16 {
    let stats = feed.hour_stats(window_start);
    let shrunk = match stats.exceed_probability_bps(threshold) {
        Some(p) => shrink_toward_half_bps(p, stats.samples, OPENING_PRIOR_SAMPLES),
        None => (crate::constants::BPS / 2) as u16, // zero samples: zero weight on history
    };
    shrunk.clamp(MIN_PRICE_BPS, MAX_PRICE_BPS)
}

/// Whether a market "value > `threshold`" may open on the window at `window_start` and follow the feed's windows
/// for up to `span_secs` after it: the threshold is below `MAX_VALUE` (a final value never exceeds it), the feed is
/// active, has [`MIN_CLEAN_ROUNDS`] clean rounds and [`MIN_HOUR_SAMPLES`] samples in the window's hour of day under
/// its current spec, that hour's mean is at least [`MIN_EXPECTED_VALUE`], every hour of day from `window_start` to
/// `window_start + span_secs` has at least [`MIN_FAILURE_SAMPLES`] recorded rounds of which at most
/// [`MAX_FAILURE_RATE_BPS`] failed, and history does not already decide the market (the unshrunk probability is
/// within the price bounds, so [`opening_price_bps`] is not clamped).
pub fn check_eligible(feed: &Feed, window_start: i64, threshold: u64, span_secs: u32) -> Result<()> {
    require!(threshold < MAX_VALUE, OracleError::IneligibleThreshold);
    require!(feed.status == FeedStatus::Active, OracleError::FeedNotActive);
    require!(feed.clean_rounds >= MIN_CLEAN_ROUNDS, OracleError::IneligibleFeedHistory);
    let stats = feed.hour_stats(window_start);
    require!(stats.samples >= MIN_HOUR_SAMPLES, OracleError::IneligibleHourHistory);
    let mean = stats.mean().ok_or(OracleError::IneligibleHourHistory)?;
    require!(mean >= MIN_EXPECTED_VALUE, OracleError::IneligibleExpectedValue);
    for hour in hours_spanned(window_start, span_secs) {
        let stats = &feed.histogram[hour];
        let rounds = stats.samples as u64 + stats.failures as u64;
        require!(rounds >= MIN_FAILURE_SAMPLES as u64, OracleError::IneligibleHourHistory);
        let failure_rate = stats.failure_rate_bps().ok_or(OracleError::IneligibleHourHistory)?;
        require!(failure_rate <= MAX_FAILURE_RATE_BPS, OracleError::IneligibleFailureRate);
    }
    let p = stats.exceed_probability_bps(threshold).ok_or(OracleError::IneligibleHourHistory)?;
    require!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p), OracleError::IneligibleThreshold);
    Ok(())
}

/// The hours of day (indices of `Feed::histogram`) that `[window_start, window_start + span_secs]` touches, each once.
fn hours_spanned(window_start: i64, span_secs: u32) -> impl Iterator<Item = usize> {
    let first = hour_of_day(window_start);
    let into_hour = window_start.rem_euclid(SECONDS_PER_HOUR);
    let later = ((into_hour + span_secs as i64) / SECONDS_PER_HOUR).min(HOURS_PER_DAY as i64 - 1) as usize;
    (0..=later).map(move |k| (first + k) % HOURS_PER_DAY)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{HourStats, Tolerance};

    const NINE_AM: i64 = 1_796_461_200; // 2026-12-05T09:00:00Z

    fn feed(clean_rounds: u64, hour9: &[u64]) -> Feed {
        let mut histogram = [HourStats::default(); HOURS_PER_DAY];
        for &v in hour9 {
            histogram[9].record(v).unwrap();
        }
        Feed {
            tag: *b"tokyo\0\0\0",
            tag_len: 5,
            creator: Pubkey::default(),
            registered_at: 0,
            bond: 0,
            status: FeedStatus::Active,
            rewarded: true,
            spec_hash: [0; 32],
            spec_version: 1,
            cadence_secs: 600,
            offset_secs: 0,
            quorum: 2,
            tolerance: Tolerance { abs: 2, bps: 0 },
            rounds_opened: clean_rounds,
            clean_rounds,
            failures: 0,
            histogram,
            bump: 0,
            name: "tokyo".into(),
            spec_uri: "u".into(),
        }
    }

    fn code(e: anchor_lang::error::Error) -> u32 {
        match e {
            anchor_lang::error::Error::AnchorError(a) => a.error_code_number,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn opening_price_shrinks_and_clamps() {
        // No history this hour: 50%.
        assert_eq!(opening_price_bps(&feed(0, &[]), NINE_AM, 40), 5_000);
        // [30, 60]: P(> 60) = 1512 unshrunk; 2 samples weigh 2/14 → 1428 bps; 5000 − 3488·0.1428 = 4502.
        assert_eq!(opening_price_bps(&feed(2, &[30, 60]), NINE_AM, 60), 4_502);
        // 1200 samples of the same spread: still P(> 60) = 1512 unshrunk, now weighing 1200/1212 → 9900 bps:
        // 5000 − 3488·0.99 = 1547. Clamped at the bounds.
        let many: Vec<u64> = [30, 60].repeat(600);
        assert_eq!(opening_price_bps(&feed(1200, &many), NINE_AM, 60), 1_547);
        assert_eq!(opening_price_bps(&feed(1200, &many), NINE_AM, 0), MAX_PRICE_BPS);
        assert_eq!(opening_price_bps(&feed(1200, &many), NINE_AM, 10_000), MIN_PRICE_BPS);
        // Other hours are unaffected by hour 9's history.
        assert_eq!(opening_price_bps(&feed(1200, &many), NINE_AM + 3_600, 60), 5_000);
    }

    /// Four values, three times: twelve rounds, above MIN_FAILURE_SAMPLES.
    const TRAFFIC: [u64; 12] = [35, 57, 41, 47, 35, 57, 41, 47, 35, 57, 41, 47];

    #[test]
    fn eligibility() {
        let traffic = TRAFFIC;
        assert!(check_eligible(&feed(12, &traffic), NINE_AM, 45, 0).is_ok());
        let err = |f: &Feed, k| code(check_eligible(f, NINE_AM, k, 0).unwrap_err());
        let n = |e: OracleError| anchor_lang::error::ERROR_CODE_OFFSET + e as u32;
        assert_eq!(err(&feed(11, &traffic), 45), n(OracleError::IneligibleFeedHistory));
        assert_eq!(err(&feed(12, &traffic[..2]), 45), n(OracleError::IneligibleHourHistory));
        assert_eq!(err(&feed(12, &[1, 2, 3]), 2), n(OracleError::IneligibleExpectedValue));
        assert_eq!(err(&feed(12, &traffic), 200), n(OracleError::IneligibleThreshold));
        assert_eq!(err(&feed(12, &traffic), 0), n(OracleError::IneligibleThreshold));
        assert_eq!(err(&feed(12, &traffic), MAX_VALUE), n(OracleError::IneligibleThreshold));
        assert_eq!(err(&feed(12, &traffic), u64::MAX), n(OracleError::IneligibleThreshold));
        let mut retired = feed(12, &traffic);
        retired.status = FeedStatus::Retired;
        assert_eq!(err(&retired, 45), n(OracleError::FeedNotActive));
    }

    #[test]
    fn an_hour_whose_rounds_fail_too_often_is_ineligible() {
        // Nine samples: one failure is 10% of ten rounds (eligible), two are 2/11 = 18.2% (not).
        let nine = [35, 57, 41, 47, 52, 38, 44, 49, 40];
        let with_failures = |n: u32| {
            let mut f = feed(12, &nine);
            f.histogram[9].failures = n;
            f
        };
        assert!(check_eligible(&with_failures(1), NINE_AM, 45, 0).is_ok());
        let err = code(check_eligible(&with_failures(2), NINE_AM, 45, 0).unwrap_err());
        assert_eq!(err, anchor_lang::error::ERROR_CODE_OFFSET + OracleError::IneligibleFailureRate as u32);
        // Nine rounds are too few to tell a failure rate: ineligible whatever it is.
        let err = code(check_eligible(&with_failures(0), NINE_AM, 45, 0).unwrap_err());
        assert_eq!(err, anchor_lang::error::ERROR_CODE_OFFSET + OracleError::IneligibleHourHistory as u32);
    }

    #[test]
    fn every_hour_a_market_can_follow_must_have_rare_failures() {
        let n = |e: OracleError| anchor_lang::error::ERROR_CODE_OFFSET + e as u32;
        // A window at 09:40 followed for 3 h reaches into hour 12.
        let window = NINE_AM + 40 * 60;
        let span = 3 * 3_600;
        let mut f = feed(12, &TRAFFIC);
        // Only hour 9 has history: the later hours have no rounds to tell a failure rate from.
        assert_eq!(code(check_eligible(&f, window, 45, span).unwrap_err()), n(OracleError::IneligibleHourHistory));
        for hour in 10..=12 {
            f.histogram[hour] = f.histogram[9];
        }
        assert!(check_eligible(&f, window, 45, span).is_ok());
        // Failures in hour 12 (3 of 15) bar the market; in hour 13, beyond its reach, they do not.
        let mut late = f.clone();
        late.histogram[12].failures = 3;
        assert_eq!(code(check_eligible(&late, window, 45, span).unwrap_err()), n(OracleError::IneligibleFailureRate));
        let mut later = f.clone();
        later.histogram[13].failures = 3;
        assert!(check_eligible(&later, window, 45, span).is_ok());
        // The hours wrap past midnight.
        assert_eq!(hours_spanned(NINE_AM + 14 * 3_600 + 40 * 60, span).collect::<Vec<_>>(), vec![23, 0, 1, 2]);
        assert_eq!(hours_spanned(NINE_AM, 0).collect::<Vec<_>>(), vec![9]);
    }

    #[test]
    fn thresholds_at_or_above_max_value_are_ineligible() {
        // Traffic near MAX_VALUE: by history alone a threshold of MAX_VALUE is a coin flip, but no final value can
        // exceed MAX_VALUE, so the market would be decided.
        let near_max = [MAX_VALUE - 6, MAX_VALUE - 2, MAX_VALUE, MAX_VALUE - 4].repeat(3);
        let f = feed(12, &near_max);
        let p = f.hour_stats(NINE_AM).exceed_probability_bps(MAX_VALUE).unwrap();
        assert!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p), "{p}");
        assert!(check_eligible(&f, NINE_AM, MAX_VALUE - 1, 0).is_ok());
        let err = code(check_eligible(&f, NINE_AM, MAX_VALUE, 0).unwrap_err());
        assert_eq!(err, anchor_lang::error::ERROR_CODE_OFFSET + OracleError::IneligibleThreshold as u32);
    }

    #[test]
    fn price_and_eligibility_agree_over_the_whole_range() {
        let f = feed(12, &[35, 57, 41, 47, 52, 38].repeat(2));
        let stats = f.hour_stats(NINE_AM);
        let mut eligible = 0;
        let mut last_price = u16::MAX;
        for k in crate::histogram::tests::sampled_thresholds() {
            let price = opening_price_bps(&f, NINE_AM, k);
            assert!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&price));
            assert!(price <= last_price, "price rises at {k}");
            last_price = price;
            let p = stats.exceed_probability_bps(k).unwrap();
            let shrunk = shrink_toward_half_bps(p, stats.samples, OPENING_PRIOR_SAMPLES);
            if check_eligible(&f, NINE_AM, k, 0).is_ok() {
                // An eligible market opens at its unclamped, shrunk probability.
                eligible += 1;
                assert_eq!(price, shrunk, "{k}");
                assert!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p));
            } else {
                // Ineligible only by threshold here: history decides it, or it is out of the value range.
                assert!(!(MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p) || k >= MAX_VALUE, "{k}");
            }
        }
        assert!(eligible > 10);
    }
}
