//! What a binary market "value > threshold" on a feed window may open at, and whether it may open at all. The
//! oracle knows nothing about markets; [`FeedPricing`] is the single owner of the rule that market programs apply,
//! as pure functions over a `Feed` they read directly.

use core::num::{NonZeroU16, NonZeroU32};

use anchor_lang::prelude::*;

use crate::constants::MAX_VALUE;
use crate::error::OracleError;
use crate::histogram::{shrink_toward_half_bps, DispersionPrior, PooledDispersion};
use crate::schedule;
use crate::state::{Feed, FeedStatus};

/// Samples at which an hour's history weighs half in the opening price (two days at a 10-minute cadence).
pub const OPENING_PRIOR_SAMPLES: NonZeroU32 = match NonZeroU32::new(12) {
    Some(n) => n,
    None => unreachable!(),
};
/// Samples at which an hour's own dispersion ratio (variance ÷ mean) and the feed's pooled ratio weigh equally in the
/// variance the opening price uses (`k` in `r = (n·r_h + k·R) / (n + k)`, [`DispersionPrior`]).
///
/// Equal to [`OPENING_PRIOR_SAMPLES`], so an hour's own history counts half, in its spread as in its mean, at the
/// same sample count. A smaller value would not be justified: a variance estimate, and so a ratio, is noisier than a
/// mean from the same samples (for normal data the variance's relative standard error is `√(2/(n − 1))`, 100% at the
/// eligibility minimum of 3 samples), and at 3 samples k = 12 already takes 80% of the ratio from the pool. A larger
/// one would keep an hour that is genuinely more (or less) dispersed than the feed priced as the feed long after its
/// own estimate has settled.
pub const VARIANCE_PRIOR_SAMPLES: NonZeroU16 = match NonZeroU16::new(12) {
    Some(n) => n,
    None => unreachable!(),
};
const _: () = assert!(VARIANCE_PRIOR_SAMPLES.get() as u32 == OPENING_PRIOR_SAMPLES.get());

/// pm-AMM's price bounds.
pub const MIN_PRICE_BPS: u16 = 100;
pub const MAX_PRICE_BPS: u16 = 9_900;
/// Eligibility: rounds the feed must have finalized with a value in its current stats epoch (`Feed::stats_epoch`).
pub const MIN_CLEAN_ROUNDS: u64 = 12;
/// Eligibility: finalized samples in the window's hour of day.
pub const MIN_HOUR_SAMPLES: u32 = 3;
/// Eligibility: floor on the hour's mean value.
pub const MIN_EXPECTED_VALUE: u64 = 10;
/// Eligibility: ceiling on the feed's failure rate in its current stats epoch (`Feed::failure_rate_bps`: failed rounds,
/// including windows of an active feed that were never opened, per recorded round). Failures are a property of the
/// feed (outages, rate limits), not of the hour of day, so they are measured feed-wide, while the hour-of-day
/// histogram prices values. A market that rolls over failed windows and resolves NO after enough of them (the pm-AMM
/// adapter) prices only "value > K" when failures are rare: then several consecutive failures are improbable unless
/// the feed stops behaving as it has (an outage), which is the disclosed NO.
pub const MAX_FAILURE_RATE_BPS: u16 = 1_000;
/// Eligibility: rounds (finalized or failed) the feed must have recorded in its current stats epoch for its failure
/// rate to count. With one round per 15 minutes, six hours.
pub const MIN_FAILURE_SAMPLES: u32 = 24;

/// A feed's history, ready to price markets on its windows: the feed and its pooled dispersion ratio, computed once
/// ([`FeedPricing::of`]) and shared by [`FeedPricing::check_eligible`] and [`FeedPricing::opening_price_bps`], which
/// both go through the one [`FeedPricing::history_probability_bps`].
#[derive(Clone, Copy, Debug)]
pub struct FeedPricing<'a> {
    feed: &'a Feed,
    prior: Option<DispersionPrior>,
}

impl<'a> FeedPricing<'a> {
    /// The pricing of `feed`'s current history: its dispersion ratio pooled over its **operating** hours
    /// ([`PooledDispersion`]), with weight [`VARIANCE_PRIOR_SAMPLES`]; none if no operating hour has two samples and
    /// a mean above 0.
    pub fn of(feed: &'a Feed) -> Self {
        let operating = feed
            .histogram
            .iter()
            .enumerate()
            .filter(|&(hour, _)| schedule::is_operating_hour(feed.hours, hour))
            .map(|(_, stats)| stats);
        let prior =
            PooledDispersion::of(operating).map(|pooled| DispersionPrior { pooled, samples: VARIANCE_PRIOR_SAMPLES });
        Self { feed, prior }
    }

    /// What the window's hour is shrunk toward: `None` without a pool.
    pub fn prior(&self) -> Option<&DispersionPrior> {
        self.prior.as_ref()
    }

    /// `P(value > threshold)` for the window at `window_start`, in basis points, from the feed's history: the
    /// window's hour of day, its dispersion ratio shrunk toward the pool
    /// ([`HourStats::exceed_probability_bps`](crate::state::HourStats::exceed_probability_bps)). Without a pool the
    /// hour's own variance stands (still floored at its mean). `None` without samples in the hour. The one
    /// probability that both [`Self::opening_price_bps`] and [`Self::check_eligible`] use.
    pub fn history_probability_bps(&self, window_start: i64, threshold: u64) -> Option<u16> {
        self.feed.hour_stats(window_start).exceed_probability_bps(threshold, self.prior.as_ref())
    }

    /// Opening price of "value > `threshold`" for the window at `window_start`, in basis points:
    /// [`Self::history_probability_bps`], shrunk toward 50% with [`OPENING_PRIOR_SAMPLES`] for the uncertainty in the
    /// hour's mean, clamped to `MIN_PRICE_BPS..=MAX_PRICE_BPS`. An hour without samples opens at 50%.
    pub fn opening_price_bps(&self, window_start: i64, threshold: u64) -> u16 {
        let stats = self.feed.hour_stats(window_start);
        let shrunk = match self.history_probability_bps(window_start, threshold) {
            Some(p) => shrink_toward_half_bps(p, stats.samples, OPENING_PRIOR_SAMPLES),
            None => (crate::constants::BPS / 2) as u16, // zero samples: zero weight on history
        };
        shrunk.clamp(MIN_PRICE_BPS, MAX_PRICE_BPS)
    }

    /// Whether a market "value > `threshold`" may open on the window at `window_start`: the threshold is below
    /// `MAX_VALUE` (a final value never exceeds it), the feed is active, has [`MIN_CLEAN_ROUNDS`] clean rounds and
    /// [`MIN_HOUR_SAMPLES`] samples in the window's hour of day in its current stats epoch, that hour's mean is at
    /// least [`MIN_EXPECTED_VALUE`], the feed has recorded at least [`MIN_FAILURE_SAMPLES`] rounds in its current
    /// stats epoch of which at most [`MAX_FAILURE_RATE_BPS`] failed, and history does not already decide the market
    /// ([`Self::history_probability_bps`], before the shrink toward 50%, is within the price bounds, so
    /// [`Self::opening_price_bps`] is not clamped).
    pub fn check_eligible(&self, window_start: i64, threshold: u64) -> Result<()> {
        let feed = self.feed;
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
        let p = self.history_probability_bps(window_start, threshold).ok_or(OracleError::IneligibleHourHistory)?;
        require!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p), OracleError::IneligibleThreshold);
        Ok(())
    }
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
            stats_epoch: 1,
            name: "tokyo".into(),
            spec_uri: "u".into(),
        }
    }

    fn prob(feed: &Feed, window_start: i64, threshold: u64) -> Option<u16> {
        FeedPricing::of(feed).history_probability_bps(window_start, threshold)
    }

    fn price(feed: &Feed, window_start: i64, threshold: u64) -> u16 {
        FeedPricing::of(feed).opening_price_bps(window_start, threshold)
    }

    fn eligible(feed: &Feed, window_start: i64, threshold: u64) -> Result<()> {
        FeedPricing::of(feed).check_eligible(window_start, threshold)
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
        assert_eq!(price(&feed(0, &[]), NINE_AM, 40), 5_000);
        // [30, 60] alone: its ratio 225/45 = 5 is shrunk toward the pool of its own SS/mean over one degree of
        // freedom, 450/45 = 10: r = (2·5 + 12·10)/14 = 9.29, n²σ² = 180·r = 1671.4 → 1672, so
        // z = 62 / (2·⌈√1672⌉) = 62/82 → 0.756: P(> 60) = 2420 − ⌊301·0.56⌋ = 2252 unshrunk; 2 samples weigh 2/14 →
        // 1428 bps; 5000 − 2748·0.1428 = 4608.
        assert_eq!(price(&feed(2, &[30, 60]), NINE_AM, 60), 4_608);
        // 1200 samples of the same spread: the pool (5.004) barely moves the variance (⌈√n²σ²⌉ = 18001, 18000
        // unshrunk), so P(> 60) = 1512, now weighing 1200/1212 → 9900 bps: 5000 − 3488·0.99 = 1547. Clamped at the
        // bounds.
        let many: Vec<u64> = [30, 60].repeat(600);
        assert_eq!(price(&feed(1200, &many), NINE_AM, 60), 1_547);
        assert_eq!(price(&feed(1200, &many), NINE_AM, 0), MAX_PRICE_BPS);
        assert_eq!(price(&feed(1200, &many), NINE_AM, 10_000), MIN_PRICE_BPS);
        // Other hours are unaffected by hour 9's history.
        assert_eq!(price(&feed(1200, &many), NINE_AM + 3_600, 60), 5_000);
    }

    #[test]
    fn eligibility() {
        let traffic = [35, 57, 41, 47];
        assert!(eligible(&feed(24, &traffic), NINE_AM, 45).is_ok());
        let err = |f: &Feed, k| code(eligible(f, NINE_AM, k).unwrap_err());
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
            code(eligible(&with_failures(23, 0), NINE_AM, 45).unwrap_err()),
            n(OracleError::IneligibleFeedHistory)
        );
        assert!(eligible(&with_failures(22, 2), NINE_AM, 45).is_ok());
        // 3 failures in 30 rounds is 10% (eligible); 4 in 31 is 12.9% (not). Feed-wide: the failing hours need not be
        // the window's (hour 9's own statistics have no failures here).
        assert!(eligible(&with_failures(27, 3), NINE_AM, 45).is_ok());
        let failing = with_failures(27, 4);
        assert_eq!(failing.histogram[9].failures, 0);
        assert_eq!(code(eligible(&failing, NINE_AM, 45).unwrap_err()), n(OracleError::IneligibleFailureRate));
    }

    #[test]
    fn thresholds_at_or_above_max_value_are_ineligible() {
        // Traffic near MAX_VALUE: by history alone a threshold of MAX_VALUE is a coin flip, but no final value can
        // exceed MAX_VALUE, so the market would be decided.
        let near_max = [MAX_VALUE - 6, MAX_VALUE - 2, MAX_VALUE, MAX_VALUE - 4];
        let f = feed(24, &near_max);
        let p = prob(&f, NINE_AM, MAX_VALUE).unwrap();
        assert!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p), "{p}");
        assert!(eligible(&f, NINE_AM, MAX_VALUE - 1).is_ok());
        let err = code(eligible(&f, NINE_AM, MAX_VALUE).unwrap_err());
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
    fn price_and_eligibility_use_the_ratio_shrunk_toward_the_pool() {
        let f = wild_hour_feed();
        let hour = f.hour_stats(NINE_AM);
        // By hand in `histogram::tests`: P(> 150) is 1113 bps with the pooled ratio, 2685 with the hour's own variance.
        assert_eq!(prob(&f, NINE_AM, 150), Some(1_113));
        assert_eq!(hour.exceed_probability_bps(150, None), Some(2_685));
        // 3 samples weigh 3/15 → 2000 bps: 5000 − 3887·0.2 = 4223.
        assert_eq!(price(&f, NINE_AM, 150), 4_223);
        // P(> 200): z = 603/248 → 2.431, 107 − ⌊25·0.31⌋ = 76 bps: history decides it (with the hour's own variance
        // it would be z = 603/490 → 1.230, 1151 − ⌊183·0.30⌋ = 1097 bps, and eligible).
        assert_eq!(prob(&f, NINE_AM, 200), Some(76));
        assert_eq!(hour.exceed_probability_bps(200, None), Some(1_097));
        let err = code(eligible(&f, NINE_AM, 200).unwrap_err());
        assert_eq!(err, anchor_lang::error::ERROR_CODE_OFFSET + OracleError::IneligibleThreshold as u32);
        assert!(eligible(&f, NINE_AM, 150).is_ok());
    }

    #[test]
    fn without_a_pool_the_hour_s_own_variance_prices() {
        // One sample per hour: no ratio anywhere, so the hour's own variance (0, floored at the mean) stands.
        let mut f = feed(24, &[]);
        for hour in 0..HOURS_PER_DAY {
            f.histogram[hour].record(40 + hour as u64).unwrap();
        }
        assert_eq!(FeedPricing::of(&f).prior(), None);
        for k in crate::histogram::tests::sampled_thresholds() {
            let own = f.hour_stats(NINE_AM).exceed_probability_bps(k, None);
            assert_eq!(prob(&f, NINE_AM, k), own, "{k}");
        }
        // 49 > 48 with σ² = mean = 49: z = (97 − 98)/(2·7) → −0.071, 5000 + 398·0.71 = 5282.
        assert_eq!(prob(&f, NINE_AM, 48), Some(5_282));
    }

    #[test]
    fn a_quiet_hour_beside_busy_ones_opens_at_its_own_scale() {
        // The money review's probe: 23 hours of 40 samples cycling [75, 90, 100, 110, 125] (mean 100, ratio 2.9) and
        // hour 9 of mean 5 cycling [3, 5, 7, 4, 6, 5]. Pooling raw variance opened "> 8" at 4820 / 4432 / 3584 bps
        // with 3 / 12 / 48 samples in hour 9, and "> 12" (an event of ~0.05%) at 2299 with 48. The pooled ratio keeps
        // hour 9 near its Poisson scale: with 48 samples it is Poisson (σ² = mean).
        let quiet = |n: usize| {
            let mut f = feed(24, &(0..n).map(|i| [3, 5, 7, 4, 6, 5][i % 6]).collect::<Vec<_>>());
            for hour in (0..HOURS_PER_DAY).filter(|&h| h != 9) {
                for i in 0..40 {
                    f.histogram[hour].record([75, 90, 100, 110, 125][i % 5]).unwrap();
                }
            }
            f
        };
        for (n, k, opening) in [(3, 8, 4_341), (12, 8, 3_076), (48, 8, 1_482), (48, 10, 1_060), (48, 12, 1_004)] {
            assert_eq!(price(&quiet(n), NINE_AM, k), opening, "n {n} k {k}");
        }
        assert_eq!(prob(&quiet(48), NINE_AM, 12), Some(5));
    }

    #[test]
    fn the_pool_covers_the_operating_hours_only() {
        // Hour 9 [0, 100, 200] and hour 10 calm [95, 100, 105]; every other hour holds wild samples [0, 500, 1000]
        // (a feed's stats epoch never has samples outside its hours; this pins that the pool would ignore them).
        let mut f = feed(24, &[0, 100, 200]);
        for v in [95, 100, 105] {
            f.histogram[10].record(v).unwrap();
        }
        for hour in (0..HOURS_PER_DAY).filter(|&h| h != 9 && h != 10) {
            for v in [0, 500, 1_000] {
                f.histogram[hour].record(v).unwrap();
            }
        }
        f.hours = (1 << 9) | (1 << 10);
        let operating = PooledDispersion::of(&f.histogram[9..=10]).unwrap();
        assert_eq!(FeedPricing::of(&f).prior().map(|p| p.pooled), Some(operating));
        let expected = f.histogram[9]
            .exceed_probability_bps(150, Some(&DispersionPrior { pooled: operating, samples: VARIANCE_PRIOR_SAMPLES }));
        assert_eq!(prob(&f, NINE_AM, 150), expected);
        // With every hour operating the wild hours widen the pool, and the price moves toward 50%.
        let narrow = prob(&f, NINE_AM, 150).unwrap();
        f.hours = crate::schedule::ALL_HOURS;
        assert!(prob(&f, NINE_AM, 150).unwrap() > narrow);
    }

    #[test]
    fn price_and_eligibility_agree_over_the_whole_range() {
        let f = feed(24, &[35, 57, 41, 47, 52, 38]);
        let stats = f.hour_stats(NINE_AM);
        assert!(FeedPricing::of(&f).prior().is_some());
        let mut eligible_count = 0;
        let mut last_price = u16::MAX;
        for k in crate::histogram::tests::sampled_thresholds() {
            let price = price(&f, NINE_AM, k);
            assert!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&price));
            assert!(price <= last_price, "price rises at {k}");
            last_price = price;
            let p = prob(&f, NINE_AM, k).unwrap();
            let shrunk = shrink_toward_half_bps(p, stats.samples, OPENING_PRIOR_SAMPLES);
            if eligible(&f, NINE_AM, k).is_ok() {
                // An eligible market opens at its unclamped, shrunk probability.
                eligible_count += 1;
                assert_eq!(price, shrunk, "{k}");
                assert!((MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p));
            } else {
                // Ineligible only by threshold here: history decides it, or it is out of the value range.
                assert!(!(MIN_PRICE_BPS..=MAX_PRICE_BPS).contains(&p) || k >= MAX_VALUE, "{k}");
            }
        }
        assert!(eligible_count > 10);
    }
}
