//! What a binary market "value > threshold" on a feed window may open at, and whether it may open at all. The
//! oracle knows nothing about markets; these are the single owner of the rule that market programs apply, as pure
//! functions over a `Feed` they read directly.

use core::num::NonZeroU32;

use anchor_lang::prelude::*;

use crate::constants::MAX_VALUE;
use crate::error::OracleError;
use crate::histogram::{shrink_toward_half_bps, PooledVariance, VariancePrior};
use crate::state::{Feed, FeedStatus};

/// Samples at which an hour's history weighs half in the opening price (two days at a 10-minute cadence).
pub const OPENING_PRIOR_SAMPLES: NonZeroU32 = match NonZeroU32::new(12) {
    Some(n) => n,
    None => unreachable!(),
};
/// Samples at which an hour's own variance and the feed's pooled within-hour variance weigh equally in the variance
/// the opening price uses (`k` in `(n·var_h + k·pool) / (n + k)`).
///
/// Equal to [`OPENING_PRIOR_SAMPLES`], so an hour's own history counts half, in its spread as in its mean, at the
/// same sample count. A smaller value would not be justified: a variance estimate is noisier than a mean from the
/// same samples (for normal data its relative standard error is `√(2/(n − 1))`, 100% at the eligibility minimum of
/// 3 samples), and at 3 samples k = 12 already takes 80% of the variance from the pool. A larger one would keep an
/// hour that is genuinely more (or less) variable than the feed priced as the feed long after its own estimate has
/// settled.
pub const VARIANCE_PRIOR_SAMPLES: NonZeroU32 = OPENING_PRIOR_SAMPLES;

/// `P(value > threshold)` for the window at `window_start`, in basis points, from the feed's history: the window's
/// hour of day, with its variance shrunk toward the feed's pooled within-hour variance with weight
/// [`VARIANCE_PRIOR_SAMPLES`] ([`HourStats::exceed_probability_bps`](crate::state::HourStats::exceed_probability_bps)).
/// Without any hour of two samples there is no pool and the hour's own variance stands (still floored at its mean).
/// `None` without samples in the hour. The one probability that both [`opening_price_bps`] and [`check_eligible`]
/// use.
pub fn history_probability_bps(feed: &Feed, window_start: i64, threshold: u64) -> Option<u16> {
    let prior =
        PooledVariance::of(&feed.histogram).map(|pooled| VariancePrior { pooled, samples: VARIANCE_PRIOR_SAMPLES });
    feed.hour_stats(window_start).exceed_probability_bps(threshold, prior.as_ref())
}
/// pm-AMM's price bounds.
pub const MIN_PRICE_BPS: u16 = 100;
pub const MAX_PRICE_BPS: u16 = 9_900;
/// Eligibility: rounds the feed must have finalized with a value, ever.
pub const MIN_CLEAN_ROUNDS: u64 = 12;
/// Eligibility: finalized samples in the window's hour of day.
pub const MIN_HOUR_SAMPLES: u32 = 3;
/// Eligibility: floor on the hour's mean value.
pub const MIN_EXPECTED_VALUE: u64 = 10;
/// Eligibility: ceiling on the feed's failure rate under its current spec (`Feed::failure_rate_bps`: failed rounds,
/// including windows of an active feed that were never opened, per recorded round). Failures are a property of the
/// feed (outages, rate limits), not of the hour of day, so they are measured feed-wide, while the hour-of-day
/// histogram prices values. A market that rolls over failed windows and resolves NO after enough of them (the pm-AMM
/// adapter) prices only "value > K" when failures are rare: then several consecutive failures are improbable unless
/// the feed stops behaving as it has (an outage), which is the disclosed NO.
pub const MAX_FAILURE_RATE_BPS: u16 = 1_000;
/// Eligibility: rounds (finalized or failed) the feed must have recorded under its current spec for its failure rate
/// to count. With one round per 15 minutes, six hours.
pub const MIN_FAILURE_SAMPLES: u32 = 24;

/// Opening price of "value > `threshold`" for the window at `window_start`, in basis points:
/// [`history_probability_bps`], shrunk toward 50% with [`OPENING_PRIOR_SAMPLES`] for the uncertainty in the hour's
/// mean, clamped to `MIN_PRICE_BPS..=MAX_PRICE_BPS`. An hour without samples opens at 50%.
pub fn opening_price_bps(feed: &Feed, window_start: i64, threshold: u64) -> u16 {
    let stats = feed.hour_stats(window_start);
    let shrunk = match history_probability_bps(feed, window_start, threshold) {
        Some(p) => shrink_toward_half_bps(p, stats.samples, OPENING_PRIOR_SAMPLES),
        None => (crate::constants::BPS / 2) as u16, // zero samples: zero weight on history
    };
    shrunk.clamp(MIN_PRICE_BPS, MAX_PRICE_BPS)
}

/// Whether a market "value > `threshold`" may open on the window at `window_start`: the threshold is below
/// `MAX_VALUE` (a final value never exceeds it), the feed is active, has [`MIN_CLEAN_ROUNDS`] clean rounds and
/// [`MIN_HOUR_SAMPLES`] samples in the window's hour of day under its current spec, that hour's mean is at least
/// [`MIN_EXPECTED_VALUE`], the feed has recorded at least [`MIN_FAILURE_SAMPLES`] rounds under its current spec of
/// which at most [`MAX_FAILURE_RATE_BPS`] failed, and history does not already decide the market
/// ([`history_probability_bps`], before the shrink toward 50%, is within the price bounds, so [`opening_price_bps`]
/// is not clamped).
pub fn check_eligible(feed: &Feed, window_start: i64, threshold: u64) -> Result<()> {
    require!(threshold < MAX_VALUE, OracleError::IneligibleThreshold);
    require!(feed.status == FeedStatus::Active, OracleError::FeedNotActive);
    require!(feed.clean_rounds >= MIN_CLEAN_ROUNDS, OracleError::IneligibleFeedHistory);
    let stats = feed.hour_stats(window_start);
    require!(stats.samples >= MIN_HOUR_SAMPLES, OracleError::IneligibleHourHistory);
    let mean = stats.mean().ok_or(OracleError::IneligibleHourHistory)?;
    require!(mean >= MIN_EXPECTED_VALUE, OracleError::IneligibleExpectedValue);
    require!(feed.recorded_rounds() >= MIN_FAILURE_SAMPLES as u128, OracleError::IneligibleFeedHistory);
    let failure_rate = feed.failure_rate_bps().ok_or(OracleError::IneligibleFeedHistory)?;
    require!(failure_rate <= MAX_FAILURE_RATE_BPS, OracleError::IneligibleFailureRate);
    let p = history_probability_bps(feed, window_start, threshold).ok_or(OracleError::IneligibleHourHistory)?;
    require!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p), OracleError::IneligibleThreshold);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::constants::HOURS_PER_DAY;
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
            source: parallax_core::source::SourceLocator::parse("youtube:ErHJBXTmm2Q").unwrap().into(),
            source_operator: Pubkey::default(),
            source_operator_appointer: Pubkey::default(),
            hours: crate::schedule::ALL_HOURS,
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
        // [30, 60] alone: its variance 225 is shrunk toward the pool of its own sample variance 450:
        // n²·V = 900 + ⌊12·(1800 − 900)/14⌋ = 1671, so z = 62 / (2·⌊√1671⌋) = 62/80 → 0.775: P(> 60) = 2420 − 301·0.75
        // = 2195 unshrunk; 2 samples weigh 2/14 → 1428 bps; 5000 − 2805·0.1428 = 4600.
        assert_eq!(opening_price_bps(&feed(2, &[30, 60]), NINE_AM, 60), 4_600);
        // 1200 samples of the same spread: the pool (225.19) barely moves the variance (⌊√n²V⌋ = 18000 as unshrunk),
        // so P(> 60) = 1512, now weighing 1200/1212 → 9900 bps: 5000 − 3488·0.99 = 1547. Clamped at the bounds.
        let many: Vec<u64> = [30, 60].repeat(600);
        assert_eq!(opening_price_bps(&feed(1200, &many), NINE_AM, 60), 1_547);
        assert_eq!(opening_price_bps(&feed(1200, &many), NINE_AM, 0), MAX_PRICE_BPS);
        assert_eq!(opening_price_bps(&feed(1200, &many), NINE_AM, 10_000), MIN_PRICE_BPS);
        // Other hours are unaffected by hour 9's history.
        assert_eq!(opening_price_bps(&feed(1200, &many), NINE_AM + 3_600, 60), 5_000);
    }

    #[test]
    fn eligibility() {
        let traffic = [35, 57, 41, 47];
        assert!(check_eligible(&feed(24, &traffic), NINE_AM, 45).is_ok());
        let err = |f: &Feed, k| code(check_eligible(f, NINE_AM, k).unwrap_err());
        let n = |e: OracleError| anchor_lang::error::ERROR_CODE_OFFSET + e as u32;
        assert_eq!(err(&feed(11, &traffic), 45), n(OracleError::IneligibleFeedHistory));
        assert_eq!(err(&feed(24, &traffic[..2]), 45), n(OracleError::IneligibleHourHistory));
        assert_eq!(err(&feed(24, &[1, 2, 3]), 2), n(OracleError::IneligibleExpectedValue));
        assert_eq!(err(&feed(24, &traffic), 200), n(OracleError::IneligibleThreshold));
        assert_eq!(err(&feed(24, &traffic), 0), n(OracleError::IneligibleThreshold));
        assert_eq!(err(&feed(24, &traffic), MAX_VALUE), n(OracleError::IneligibleThreshold));
        assert_eq!(err(&feed(24, &traffic), u64::MAX), n(OracleError::IneligibleThreshold));
        let mut retired = feed(24, &traffic);
        retired.status = FeedStatus::Retired;
        assert_eq!(err(&retired, 45), n(OracleError::FeedNotActive));
    }

    #[test]
    fn the_feed_must_have_recorded_enough_rounds_and_rarely_failed() {
        let n = |e: OracleError| anchor_lang::error::ERROR_CODE_OFFSET + e as u32;
        let traffic = [35, 57, 41, 47];
        let with_failures = |clean_rounds: u64, failures: u64| {
            let mut f = feed(clean_rounds, &traffic);
            f.failures = failures;
            f
        };
        // 23 recorded rounds are too few to tell a failure rate, whatever it is; 24 are enough.
        assert_eq!(
            code(check_eligible(&with_failures(23, 0), NINE_AM, 45).unwrap_err()),
            n(OracleError::IneligibleFeedHistory)
        );
        assert!(check_eligible(&with_failures(22, 2), NINE_AM, 45).is_ok());
        // 3 failures in 30 rounds is 10% (eligible); 4 in 31 is 12.9% (not). Feed-wide: the failing hours need not be
        // the window's (hour 9's own statistics have no failures here).
        assert!(check_eligible(&with_failures(27, 3), NINE_AM, 45).is_ok());
        let failing = with_failures(27, 4);
        assert_eq!(failing.histogram[9].failures, 0);
        assert_eq!(code(check_eligible(&failing, NINE_AM, 45).unwrap_err()), n(OracleError::IneligibleFailureRate));
    }

    #[test]
    fn thresholds_at_or_above_max_value_are_ineligible() {
        // Traffic near MAX_VALUE: by history alone a threshold of MAX_VALUE is a coin flip, but no final value can
        // exceed MAX_VALUE, so the market would be decided.
        let near_max = [MAX_VALUE - 6, MAX_VALUE - 2, MAX_VALUE, MAX_VALUE - 4];
        let f = feed(24, &near_max);
        let p = history_probability_bps(&f, NINE_AM, MAX_VALUE).unwrap();
        assert!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p), "{p}");
        assert!(check_eligible(&f, NINE_AM, MAX_VALUE - 1).is_ok());
        let err = code(check_eligible(&f, NINE_AM, MAX_VALUE).unwrap_err());
        assert_eq!(err, anchor_lang::error::ERROR_CODE_OFFSET + OracleError::IneligibleThreshold as u32);
    }

    /// Hour 9 [0, 100, 200] (variance 6666.7 from 3 samples) on a feed whose other 23 hours are [95, 100, 105].
    fn wild_hour_feed() -> Feed {
        let mut f = feed(24, &[0, 100, 200]);
        for hour in (0..HOURS_PER_DAY).filter(|&h| h != 9) {
            for v in [95, 100, 105] {
                f.histogram[hour].record(v).unwrap();
            }
        }
        f
    }

    #[test]
    fn price_and_eligibility_use_the_variance_shrunk_toward_the_pool() {
        let f = wild_hour_feed();
        let hour = f.hour_stats(NINE_AM);
        // By hand in `histogram::tests`: P(> 150) is 1095 bps with the pooled variance, 2679 with the hour's own.
        assert_eq!(history_probability_bps(&f, NINE_AM, 150), Some(1_095));
        assert_eq!(hour.exceed_probability_bps(150, None), Some(2_679));
        // 3 samples weigh 3/15 → 2000 bps: 5000 − 3905·0.2 = 4219.
        assert_eq!(opening_price_bps(&f, NINE_AM, 150), 4_219);
        // P(> 200): z = 603/246 → 2.451, 82 − 20·0.51 = 72 bps: history decides it (with the hour's own variance it
        // would be z = 603/488 → 1.235, 1151 − 183·0.35 = 1087 bps, and eligible).
        assert_eq!(history_probability_bps(&f, NINE_AM, 200), Some(72));
        assert_eq!(hour.exceed_probability_bps(200, None), Some(1_087));
        let err = code(check_eligible(&f, NINE_AM, 200).unwrap_err());
        assert_eq!(err, anchor_lang::error::ERROR_CODE_OFFSET + OracleError::IneligibleThreshold as u32);
        assert!(check_eligible(&f, NINE_AM, 150).is_ok());
    }

    #[test]
    fn without_a_pool_the_hour_s_own_variance_prices() {
        // One sample per hour: no within-hour variance anywhere, so the hour's own (0, floored at the mean) stands.
        let mut f = feed(24, &[]);
        for hour in 0..HOURS_PER_DAY {
            f.histogram[hour].record(40 + hour as u64).unwrap();
        }
        assert_eq!(PooledVariance::of(&f.histogram), None);
        for k in crate::histogram::tests::sampled_thresholds() {
            let own = f.hour_stats(NINE_AM).exceed_probability_bps(k, None);
            assert_eq!(history_probability_bps(&f, NINE_AM, k), own, "{k}");
        }
        // 49 > 48 with σ² = mean = 49: z = (97 − 98)/(2·7) → −0.071, 5000 + 398·0.71 = 5282.
        assert_eq!(history_probability_bps(&f, NINE_AM, 48), Some(5_282));
    }

    #[test]
    fn price_and_eligibility_agree_over_the_whole_range() {
        let f = feed(24, &[35, 57, 41, 47, 52, 38]);
        let stats = f.hour_stats(NINE_AM);
        assert!(PooledVariance::of(&f.histogram).is_some());
        let mut eligible = 0;
        let mut last_price = u16::MAX;
        for k in crate::histogram::tests::sampled_thresholds() {
            let price = opening_price_bps(&f, NINE_AM, k);
            assert!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&price));
            assert!(price <= last_price, "price rises at {k}");
            last_price = price;
            let p = history_probability_bps(&f, NINE_AM, k).unwrap();
            let shrunk = shrink_toward_half_bps(p, stats.samples, OPENING_PRIOR_SAMPLES);
            if check_eligible(&f, NINE_AM, k).is_ok() {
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
