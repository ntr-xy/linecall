//! Hour-of-day histogram: recording finalized rounds, and the integer quantities consumers derive from it (expected
//! value, spread, and how far to trust them). Pure functions, usable by market programs through this crate.
//!
//! Two shrinkages, both empirical Bayes with a consumer-chosen prior weight counted in samples:
//! - the **dispersion ratio** of an hour (variance ÷ mean; few samples make it noisy) is shrunk toward the feed's
//!   pooled ratio ([`PooledDispersion`], [`DispersionPrior`]); the hour's variance is its mean times that ratio, never
//!   less than the mean, for the normal approximation ([`HourStats::exceed_probability_bps`]). Counts are
//!   over-dispersed and their variance grows with their mean, so it is the ratio, not the variance, that hours share:
//!   a quiet hour beside busy ones keeps a quiet hour's spread;
//! - the resulting **probability** is shrunk toward 50% while the hour has few samples, for the uncertainty in the
//!   hour's mean: `p' = 50% + (p − 50%) · w`, with weight `w = n / (n + prior)` for `n` samples
//!   ([`shrink_toward_half_bps`]).
//!
//! Rounding is conservative throughout the spread: the variance and σ only ever round **up** and z toward 0, so a
//! probability is never further from 50% than the exact normal approximation (with the tail table) would put it.

use core::num::{NonZeroU16, NonZeroU32};

use crate::constants::{BPS, MAX_VALUE};
use crate::state::HourStats;

/// Fractional bits of dispersion ratios ([`PooledDispersion`] and the shrunk ratio): they are kept in units of
/// 2⁻³⁰. 30 keeps every product in a u128 (see [`HourStats::exceed_probability_bps`]) while the ratio's rounding
/// (less than 2⁻²⁹ in all) moves the variance by a relative 2⁻²⁹ at most, since the ratio used is at least 1.
pub const RATIO_FRACTION_BITS: u32 = 30;
const RATIO_ONE: u128 = 1 << RATIO_FRACTION_BITS;

const HALF_BPS: u16 = (BPS / 2) as u16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordError {
    /// The value exceeds `MAX_VALUE` (finalize fails such rounds before recording).
    ValueOutOfRange,
    /// A counter is full.
    Overflow,
}

impl HourStats {
    /// Records a finalized value.
    pub fn record(&mut self, value: u64) -> Result<(), RecordError> {
        if value > MAX_VALUE {
            return Err(RecordError::ValueOutOfRange);
        }
        self.samples = self.samples.checked_add(1).ok_or(RecordError::Overflow)?;
        self.sum = self.sum.checked_add(value).ok_or(RecordError::Overflow)?;
        self.sum_sq = self.sum_sq.checked_add(value as u128 * value as u128).ok_or(RecordError::Overflow)?;
        Ok(())
    }

    /// Records a failed round.
    pub fn record_failure(&mut self) -> Result<(), RecordError> {
        self.failures = self.failures.checked_add(1).ok_or(RecordError::Overflow)?;
        Ok(())
    }

    /// Mean of the samples, rounded down. `None` without samples.
    pub fn mean(&self) -> Option<u64> {
        (self.samples > 0).then(|| self.sum / self.samples as u64)
    }

    /// Population variance of the samples, rounded down. `None` without samples.
    ///
    /// `(n·Σx² − (Σx)²) / n²`. With every x ≤ 2³²−1 and n < 2³², both terms are below 2¹²⁸.
    pub fn variance(&self) -> Option<u128> {
        if self.samples == 0 {
            return None;
        }
        let n = self.samples as u128;
        let sum = self.sum as u128;
        Some((n * self.sum_sq - sum * sum) / (n * n))
    }

    /// Population standard deviation, rounded down. `None` without samples.
    pub fn std_dev(&self) -> Option<u64> {
        self.variance().map(|v| v.isqrt() as u64)
    }

    /// Failed rounds per round in this hour, in basis points. `None` if the hour has no rounds.
    pub fn failure_rate_bps(&self) -> Option<u16> {
        let rounds = self.samples as u64 + self.failures as u64;
        (rounds > 0).then(|| (self.failures as u64 * BPS / rounds) as u16)
    }
}

/// Upper tail of the standard normal, `Q(z) = 1 − Φ(z)`, in basis points at z = 0.0, 0.1, …, 4.0 (rounded).
const NORMAL_TAIL_BPS: [u16; 41] = [
    5000, 4602, 4207, 3821, 3446, 3085, 2743, 2420, 2119, 1841, 1587, 1357, 1151, 968, 808, 668, 548, 446, 359, 287,
    228, 179, 139, 107, 82, 62, 47, 35, 26, 19, 13, 10, 7, 5, 3, 2, 2, 1, 1, 0, 0,
];

/// `Q(z)` in basis points for `z = z_milli / 1000 ≥ 0`: linear interpolation in [`NORMAL_TAIL_BPS`], rounded up
/// (toward 50%).
fn normal_tail_bps(z_milli: u128) -> u16 {
    // Compare at full width before narrowing: z can be astronomically large for a huge threshold.
    let step = z_milli / 100;
    if step + 1 >= NORMAL_TAIL_BPS.len() as u128 {
        return 0;
    }
    let i = step as usize;
    let (hi, lo) = (NORMAL_TAIL_BPS[i] as u128, NORMAL_TAIL_BPS[i + 1] as u128);
    (hi - (hi - lo) * (z_milli % 100) / 100) as u16
}

/// `⌈√x⌉`.
fn ceil_sqrt(x: u128) -> u128 {
    let root = x.isqrt();
    root + u128::from(root * root < x)
}

impl HourStats {
    /// `n·T − S²` (n samples, S = Σx, T = Σx²): n² times the hour's population variance, n times its sum of squared
    /// deviations `SS`. Exact; below 2¹²⁶ (`n²·variance ≤ n²·MAX_VALUE²/4`).
    fn n2_variance(&self) -> u128 {
        let (n, sum) = (self.samples as u128, self.sum as u128);
        n * self.sum_sq - sum * sum
    }

    /// `SS / mean = (n·T − S²) / S`, which is `n` times the hour's dispersion ratio `variance / mean` (population
    /// variance), in units of 2^-[`RATIO_FRACTION_BITS`], rounded up. `None` when the mean is 0 (every sample 0, or
    /// none): the ratio is undefined.
    ///
    /// At most `n·MAX_VALUE·2³⁰ < 2⁹⁴`: for values in `0..=MAX_VALUE`, `variance ≤ mean·(MAX_VALUE − mean)`
    /// (Bhatia–Davis), so the ratio is below `MAX_VALUE`.
    fn scaled_ss_over_mean(&self) -> Option<u128> {
        let sum = self.sum as u128;
        if sum == 0 {
            return None;
        }
        let ss_n = self.n2_variance();
        // ⌈ss_n · 2^F / S⌉ without forming ss_n · 2^F: the quotient is < 2⁶⁴ (above) and the remainder < S < 2⁶⁴.
        Some(((ss_n / sum) << RATIO_FRACTION_BITS) + ((ss_n % sum) << RATIO_FRACTION_BITS).div_ceil(sum))
    }
}

/// A feed's pooled dispersion ratio: `R = Σ_h (SS_h / mean_h) / Σ_h (n_h − 1)` over the hours it is given with at
/// least two samples and a mean above 0, where `SS_h` is hour h's sum of squared deviations from its own mean. It is
/// how much a count varies around its hour's mean, relative to that mean (1 for a Poisson count), with the
/// differences between hours' means taken out. Kept in units of 2^-[`RATIO_FRACTION_BITS`], rounded up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PooledDispersion {
    scaled: u128,
}

impl PooledDispersion {
    /// The pool of `hours`. `None` when no hour has two samples and a mean above 0 (no ratio has been observed).
    ///
    /// Each hour's `SS_h / mean_h · 2³⁰` is rounded up, then their sum divided by the degrees of freedom, rounded up:
    /// the pool is high by at most `(hours / Σ(n_h − 1) + 1) · 2⁻³⁰`. Bounds: each term < 2⁹⁴ (see
    /// `scaled_ss_over_mean`), so a sum of up to 2³² hours stays below 2¹²⁶ (a feed has 24).
    pub fn of<'a>(hours: impl IntoIterator<Item = &'a HourStats>) -> Option<Self> {
        let (mut scaled_sum, mut dof) = (0u128, 0u128);
        for hour in hours.into_iter().filter(|h| h.samples >= 2) {
            if let Some(scaled) = hour.scaled_ss_over_mean() {
                scaled_sum += scaled;
                dof += hour.samples as u128 - 1;
            }
        }
        (dof > 0).then(|| Self { scaled: scaled_sum.div_ceil(dof) })
    }

    /// The pooled ratio in units of 2^-[`RATIO_FRACTION_BITS`]. For a feed's 24 hours, below `(2·MAX_VALUE + 1)·2³⁰
    /// < 2⁶⁴` (R < 2³⁴): a ratio of sums is at most the largest hour's ratio, `(SS_h / mean_h) / (n_h − 1) =
    /// n_h / (n_h − 1) · variance_h / mean_h`, below `2·MAX_VALUE` (see `scaled_ss_over_mean`), plus the rounding.
    pub fn scaled(&self) -> u128 {
        self.scaled
    }
}

/// What an hour's dispersion ratio is shrunk toward, and how hard: `pooled` weighs as much as `samples` samples of
/// the hour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DispersionPrior {
    pub pooled: PooledDispersion,
    pub samples: NonZeroU16,
}

impl HourStats {
    /// `n²·σ²`: n² times the variance the normal approximation uses, rounded up. `n ≥ 1`.
    ///
    /// - With a `prior`: the hour's dispersion ratio `r_h = variance / mean` shrunk toward the pool,
    ///   `r = (n·r_h + k·R) / (n + k)` with `k = prior.samples`, floored at 1 (counts are at least as dispersed as a
    ///   Poisson process), times the mean: `σ² = mean · max(r, 1)`, so `n²·σ² = n·S·max(r, 1)`. A mean of 0 (every
    ///   sample 0) has σ = 0.
    /// - Without one: the hour's own population variance, floored at its mean, `max(n·T − S², n·S)`, exact.
    ///
    /// With a prior, in units of 2⁻³⁰: `n·r_h = SS / mean` (`scaled_ss_over_mean`, rounded up),
    /// `r = ⌈(n·r_h + k·R) / (n + k)⌉`, then `⌈n·S·r⌉` as `n·S·⌊r⌋ + ⌈n·S·frac(r)⌉`. Each step rounds up; the result is
    /// high by less than `n·S·2⁻²⁹ + 1`, a relative 2⁻²⁹ since r ≥ 1. Bounds: `n·S < 2⁹⁶` and `frac(r) < 2³⁰`, so
    /// `n·S·frac(r) < 2¹²⁶`; and `n·S·⌊r⌋ ≤ n·S·r`, which is at most `(n·T − S²) + k·S·R + 2·n·S` (r's rounding adds
    /// under 2⁻²⁹ to it, R's under 2⁻²⁵), below `2¹²⁶ + 2¹⁶·2⁶⁴·2³⁴ + 2⁹⁷ < 2¹²⁷` for k < 2¹⁶ and R < 2³⁴
    /// ([`PooledDispersion::scaled`]).
    fn spread(&self, prior: Option<&DispersionPrior>) -> u128 {
        let n = self.samples as u128;
        let n_sum = n * self.sum as u128;
        let (Some(prior), Some(own)) = (prior, self.scaled_ss_over_mean()) else {
            // No prior, or a mean of 0 (where n·T − S² = n·S = 0).
            return self.n2_variance().max(n_sum);
        };
        let k = prior.samples.get() as u128;
        let ratio = (own + k * prior.pooled.scaled).div_ceil(n + k).max(RATIO_ONE);
        n_sum * (ratio >> RATIO_FRACTION_BITS) + (n_sum * (ratio & (RATIO_ONE - 1))).div_ceil(RATIO_ONE)
    }

    /// `P(value > threshold)` in basis points, from this hour's samples and the dispersion `prior`. `None` without
    /// samples.
    ///
    /// Normal approximation with a continuity correction, `Q((threshold + ½ − mean) / σ)`, with σ² from `spread`. In
    /// integers: `z = ((2·threshold + 1)·n − 2S) / (2·√spread)`, with the square root rounded up and z truncated to
    /// thousandths, and `Q` interpolated from a table at steps of 0.1, rounded toward 50%. Every rounding (σ², σ, z,
    /// the interpolation) moves the probability toward 50%: never further from it than the exact approximation.
    ///
    /// The prior is for the hour's few samples, in its spread; it says nothing about how far the hour's mean can be
    /// trusted, which is [`shrink_toward_half_bps`]'s part.
    pub fn exceed_probability_bps(&self, threshold: u64, prior: Option<&DispersionPrior>) -> Option<u16> {
        if self.samples == 0 {
            return None;
        }
        let n = self.samples as u128;
        let sum = self.sum as u128;
        let spread = self.spread(prior);
        // |num| < 2⁶⁵·2³² + 2⁶⁵, so |num|·1000 < 2¹⁰⁸.
        let num = (2 * threshold as i128 + 1) * n as i128 - 2 * sum as i128;
        let den = 2 * ceil_sqrt(spread);
        if den == 0 {
            // Every sample is 0: the value never exceeds a threshold ≥ 0.
            return Some(0);
        }
        let tail = normal_tail_bps(num.unsigned_abs() * 1000 / den);
        Some(if num >= 0 { tail } else { BPS as u16 - tail })
    }
}

/// Weight of history after `samples` samples, in basis points: `samples / (samples + prior)`, rounded down.
pub fn shrink_weight_bps(samples: u32, prior: NonZeroU32) -> u16 {
    let samples = samples as u64;
    (samples * BPS / (samples + prior.get() as u64)) as u16
}

/// `p_bps` (a probability in basis points, at most 10000) shrunk toward 50% by the weight of `samples` samples.
/// Rounds toward 50%.
pub fn shrink_toward_half_bps(p_bps: u16, samples: u32, prior: NonZeroU32) -> u16 {
    let p = p_bps.min(BPS as u16) as i64;
    let w = shrink_weight_bps(samples, prior) as i64;
    let offset = (p - HALF_BPS as i64) * w / BPS as i64; // truncates toward zero, i.e. toward 50%
    (HALF_BPS as i64 + offset) as u16
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn stats(values: &[u64]) -> HourStats {
        let mut s = HourStats::default();
        for &v in values {
            s.record(v).unwrap();
        }
        s
    }

    #[test]
    fn empty_hour_has_no_statistics() {
        let s = HourStats::default();
        assert_eq!((s.mean(), s.variance(), s.std_dev(), s.failure_rate_bps()), (None, None, None, None));
    }

    #[test]
    fn mean_variance_std_dev() {
        let s = stats(&[35, 57, 41, 47]); // mean 45, population variance 66
        assert_eq!(s.mean(), Some(45));
        assert_eq!(s.variance(), Some(66));
        assert_eq!(s.std_dev(), Some(8));
        assert_eq!(stats(&[7]).variance(), Some(0));
    }

    #[test]
    fn extreme_values_stay_exact() {
        let mut s = stats(&[MAX_VALUE, MAX_VALUE, 0]);
        assert_eq!(s.mean(), Some(MAX_VALUE * 2 / 3));
        // x̄ = 2M/3, variance = 2M²/9.
        let m = MAX_VALUE as u128;
        assert_eq!(s.variance(), Some(2 * m * m / 9));
        assert_eq!(s.record(MAX_VALUE + 1), Err(RecordError::ValueOutOfRange));
    }

    #[test]
    fn failure_rate() {
        let mut s = stats(&[10, 20, 30]);
        s.record_failure().unwrap();
        assert_eq!(s.failure_rate_bps(), Some(2_500));
    }

    #[test]
    fn exceed_probability() {
        assert_eq!(HourStats::default().exceed_probability_bps(10, None), None);
        // n = 2, S = 90, T = 4500: n·T − S² = 900 ≥ n·S = 180, so 2·√ = 60.
        let s = stats(&[30, 60]);
        assert_eq!(s.exceed_probability_bps(45, None), Some(4_869)); // z = 2/60 → 0.033
        assert_eq!(s.exceed_probability_bps(44, None), Some(5_131)); // z = −0.033
        assert_eq!(s.exceed_probability_bps(60, None), Some(1_512)); // z = 62/60 → 1.033
        assert_eq!(s.exceed_probability_bps(1_000, None), Some(0));
        // z = −178/60 → −2.966: 10000 − (19 − 6·0.66).
        assert_eq!(s.exceed_probability_bps(0, None), Some(9_984));
        // The variance floor: identical samples still spread like a Poisson count (σ² = mean = 49).
        let flat = stats(&[49, 49, 49, 49]);
        assert_eq!(flat.exceed_probability_bps(48, None), Some(5_000 + 398 * 71 / 100)); // z = −4/56 → −0.071
        assert_eq!(stats(&[0, 0]).exceed_probability_bps(0, None), Some(0));
        // Extreme thresholds are far in the tail, not wrapped back toward the middle.
        assert_eq!(s.exceed_probability_bps(u64::MAX, None), Some(0));
        assert_eq!(s.exceed_probability_bps(u64::MAX / 2, None), Some(0));
        assert_eq!(stats(&[MAX_VALUE, MAX_VALUE - 1]).exceed_probability_bps(0, None), Some(10_000));
        let crowded = HourStats { samples: u32::MAX, failures: 0, sum: 1, sum_sq: 1 };
        assert_eq!(crowded.exceed_probability_bps(u64::MAX, None), Some(0));
        for k in WRAP_THRESHOLDS {
            assert_eq!(crowded.exceed_probability_bps(k, None), Some(0), "{k}");
        }
    }

    /// For the `crowded` hour below, thresholds whose z step (≥ 2⁶⁴) has low 64 bits inside the normal table, so
    /// narrowing it before the range check would read the table instead of the far tail.
    const WRAP_THRESHOLDS: [u64; 3] = [9_222_274_301_195_721_117, 9_222_330_595_332_082_896, 9_222_386_889_468_444_675];

    /// Thresholds across the whole u64 range: every small value, then a geometric sweep, plus the extremes and the
    /// wrap points (with neighbours).
    pub(crate) fn sampled_thresholds() -> Vec<u64> {
        let mut ks: Vec<u64> = (0..2_000).collect();
        let mut k = 2_000u64;
        while let Some(next) = k.checked_add(k / 7 + 1) {
            ks.extend([k - 1, k, k + 1]);
            k = next;
        }
        ks.extend([u32::MAX as u64 - 1, u32::MAX as u64, u32::MAX as u64 + 1, u64::MAX / 2, u64::MAX - 1, u64::MAX]);
        ks.extend(WRAP_THRESHOLDS.iter().flat_map(|&k| [k - 1, k, k + 1]));
        ks.sort_unstable();
        ks.dedup();
        ks
    }

    #[test]
    fn exceed_probability_is_monotone_over_the_whole_range() {
        let ks = sampled_thresholds();
        // u32::MAX samples, all 0 but one 1: σ is tiny relative to n, so z overflows 64 bits for huge thresholds.
        let crowded = HourStats { samples: u32::MAX, failures: 0, sum: 1, sum_sq: 1 };
        let hours = [stats(&[35, 57, 41, 47]), stats(&[0, 1]), stats(&[30, 60]), stats(&[MAX_VALUE, 0, 7]), crowded];
        for hour in hours {
            let p: Vec<u16> = ks.iter().map(|&k| hour.exceed_probability_bps(k, None).unwrap()).collect();
            assert!(p.windows(2).all(|w| w[0] >= w[1]), "{hour:?}");
            assert!(p.iter().all(|&x| x <= 10_000));
            assert_eq!(*p.last().unwrap(), 0);
        }
    }

    fn prior(hours: &[HourStats]) -> DispersionPrior {
        DispersionPrior { pooled: PooledDispersion::of(hours).unwrap(), samples: NonZeroU16::new(12).unwrap() }
    }

    const R1: u128 = RATIO_ONE;

    #[test]
    fn the_pooled_ratio_and_the_shrunk_variance_by_hand() {
        // Hour A [30, 60]: n = 2, S = 90, mean 45, SS = 450, population variance 225: ratio 5, SS/mean = 10.
        // Hour B [10, 14, 18, 22]: n = 4, S = 64, mean 16, SS = 80, population variance 20: ratio 1.25, SS/mean = 5.
        // Hour C [7]: one sample, no ratio; D [0, 0]: mean 0, no ratio; empty hours count for nothing.
        let (a, b, c, d) = (stats(&[30, 60]), stats(&[10, 14, 18, 22]), stats(&[7]), stats(&[0, 0]));
        let hours = [a, b, c, d, HourStats::default()];
        // R = (10 + 5) / (1 + 3) = 3.75, exact in 2⁻³⁰ units.
        let pool = PooledDispersion::of(&hours).unwrap();
        assert_eq!(pool.scaled(), 15 * R1 / 4);
        let prior = prior(&hours);
        // A: r = (2·5 + 12·3.75) / 14 = 55/14; n²σ² = n·S·r = 180·55/14 = 707.14… → 708 (rounded up). Its own: 900.
        assert_eq!(a.spread(Some(&prior)), 708);
        assert_eq!(a.spread(None), 900);
        // B: r = (4·1.25 + 12·3.75) / 16 = 3.125: n²σ² = 256·3.125 = 800 exactly (its own variance: 320).
        assert_eq!(b.spread(Some(&prior)), 800);
        assert_eq!(b.spread(None), 320);
        // C: r = 12·3.75 / 13 = 3.4615…: 7·r = 24.23 → 25.
        assert_eq!(c.spread(Some(&prior)), 25);
        // D: mean 0, so σ = 0 whatever the pool: it never exceeds 0.
        assert_eq!(d.spread(Some(&prior)), 0);
        assert_eq!(d.exceed_probability_bps(0, Some(&prior)), Some(0));
        // P(A > 60): z = (121·2 − 180) / (2·⌈√708⌉) = 62/54 → 1.148: 1357 − ⌊206·0.48⌋ = 1259 bps (exactly: σ = 13.30,
        // z = 1.166, Q = 1219: the roundings only move it toward 50%). With its own variance, z = 62/60 → 1512.
        assert_eq!(a.exceed_probability_bps(60, Some(&prior)), Some(1_259));
        assert_eq!(a.exceed_probability_bps(60, None), Some(1_512));
        // P(B > 25): z = (51·4 − 128) / (2·⌈√800⌉) = 76/58 → 1.310: 968 − ⌊160·0.10⌋ = 952 bps (exactly: σ = 7.07,
        // z = 1.344, Q = 896). With its own variance (20, σ 4.5) it would be 175.
        assert_eq!(b.exceed_probability_bps(25, Some(&prior)), Some(952));
    }

    #[test]
    fn hours_share_the_ratio_not_the_variance() {
        // The reviewer's case: 23 hours of 40 samples cycling [75, 90, 100, 110, 125] (mean 100, variance 290: ratio
        // 2.9) and a quiet hour of mean 5 cycling [3, 5, 7, 4, 6, 5]. Pooling raw variance gave the quiet hour a σ of
        // ~17 and P(> 12) of 16–31%; pooling the ratio keeps it at a quiet hour's scale.
        let busy = stats(&(0..40).map(|i| [75, 90, 100, 110, 125][i % 5]).collect::<Vec<_>>());
        // (samples in the quiet hour, threshold, P with the pool, P with its own variance floored at the mean)
        for (n, k, pooled, own) in [
            (3, 8, 1_704, 668),
            (3, 12, 206, 7),
            (12, 8, 1_151, 602),
            (12, 12, 52, 5),
            // With 48 samples its own ratio (0.33) dominates; floored at 1, it is Poisson: σ² = mean = 5.
            (48, 8, 602, 602),
            (48, 12, 5, 5),
        ] {
            let quiet = stats(&(0..n).map(|i| [3, 5, 7, 4, 6, 5][i % 6]).collect::<Vec<_>>());
            let mut hours = [busy; 24];
            hours[14] = quiet;
            let prior = prior(&hours);
            assert_eq!(quiet.exceed_probability_bps(k, Some(&prior)), Some(pooled), "n {n} k {k}");
            assert_eq!(quiet.exceed_probability_bps(k, None), Some(own), "n {n} k {k}");
        }
    }

    #[test]
    fn a_wild_hour_with_three_samples_is_pulled_toward_the_pool() {
        // Hour 9 [0, 100, 200]: SS = 20000, mean 100, SS/mean = 200 (ratio 66.7). 23 calm hours [95, 100, 105]:
        // SS/mean = 0.5 each. With equal means, pooling the ratio is pooling the variance.
        let wild = stats(&[0, 100, 200]);
        let calm = stats(&[95, 100, 105]);
        let mut hours = [calm; 24];
        hours[9] = wild;
        // R = (200 + 23·0.5) / (24·2) = 4.40625, exact.
        let prior = prior(&hours);
        assert_eq!(prior.pooled.scaled(), 141 * R1 / 32);
        // r = (200 + 12·4.40625) / 15 = 16.858: σ² = 1685.8 (σ 41.1, was 81.6). n·S·r = 15172.5 → 15173.
        assert_eq!(wild.spread(Some(&prior)), 15_173);
        // P(> 150): z = 303 / (2·⌈√15173⌉) = 303/248 → 1.221: 1151 − ⌊183·0.21⌋ = 1113 bps. With the hour's own
        // variance: 303 / (2·⌈√60000⌉) = 303/490 → 0.618: 2743 − ⌊323·0.18⌋ = 2685.
        assert_eq!(wild.exceed_probability_bps(150, Some(&prior)), Some(1_113));
        assert_eq!(wild.exceed_probability_bps(150, None), Some(2_685));
        // A calm hour (ratio 0.17) is pulled up toward the pool: r = (0.5 + 12·4.40625) / 15 = 3.558, 900·r = 3202.5.
        assert_eq!(calm.spread(Some(&prior)), 3_203);
    }

    #[test]
    fn without_a_ratio_in_any_hour_there_is_no_pool() {
        assert_eq!(PooledDispersion::of(&[HourStats::default(); 24]), None);
        assert_eq!(PooledDispersion::of(&[stats(&[7]), stats(&[9]), HourStats::default()]), None);
        // Hours of zeros have no ratio (mean 0).
        assert_eq!(PooledDispersion::of(&[stats(&[0, 0, 0]), stats(&[7])]), None);
        assert!(PooledDispersion::of(&[stats(&[7]), stats(&[9, 9])]).is_some());
        // Two equal samples: a pool of 0, which pulls the ratio down, never below the Poisson floor of 1.
        let flat = stats(&[49, 49]);
        let zero = prior(&[flat, stats(&[0, 0])]);
        assert_eq!(zero.pooled.scaled(), 0);
        assert_eq!(stats(&[30, 60]).spread(Some(&zero)), 180); // r = 10/14 < 1: n·S
        assert_eq!(flat.spread(Some(&zero)), 2 * 98);
        // Under-dispersed hours: the pool (0.1) and the shrunk ratio are below 1; the floor binds.
        let under = stats(&[9, 10, 11]);
        assert_eq!(under.spread(Some(&prior(&[under; 24]))), 3 * 30);
    }

    /// Histograms at the limits: 2³² − 1 samples per hour of values in {0, MAX_VALUE}, and priors up to u16::MAX.
    #[test]
    fn the_pool_and_the_shrink_stay_in_range_at_max_value() {
        let m = MAX_VALUE as u128;
        let n = u32::MAX;
        let half = (n / 2) as u128; // values MAX_VALUE; the rest 0
        let spread_out = HourStats { samples: n, failures: 0, sum: (half * m) as u64, sum_sq: half * m * m };
        let pair = stats(&[0, MAX_VALUE]); // SS/mean = MAX_VALUE over one degree of freedom: a pool of MAX_VALUE
        let all_max = HourStats { samples: n, failures: 0, sum: (n as u128 * m) as u64, sum_sq: n as u128 * m * m };
        let crowded = HourStats { samples: n, failures: 0, sum: 1, sum_sq: 1 };

        // The largest pool numerator: 24 hours of SS/mean = n·(MAX_VALUE − half·MAX_VALUE/n) ≈ 2⁶³.
        let widest = PooledDispersion::of(&[spread_out; 24]).unwrap();
        let own = spread_out.scaled_ss_over_mean().unwrap();
        assert_eq!(widest.scaled(), (24 * own).div_ceil(24 * (n as u128 - 1)));
        assert_eq!(PooledDispersion::of(&[pair]).unwrap().scaled(), m << RATIO_FRACTION_BITS);

        let ks = sampled_thresholds();
        for pool in [widest, PooledDispersion::of(&[pair]).unwrap(), PooledDispersion::of(&[crowded]).unwrap()] {
            for samples in [NonZeroU16::new(12).unwrap(), NonZeroU16::MAX] {
                let prior = DispersionPrior { pooled: pool, samples };
                for hour in [spread_out, pair, all_max, crowded, stats(&[1])] {
                    // Between n·S (the floor) and the larger of the hour's own n²·variance and n·S times the pool's
                    // ratio, a weighted mean of the two, plus the rounding.
                    let n_sum = hour.samples as u128 * hour.sum as u128;
                    let spread = hour.spread(Some(&prior));
                    let ceiling = hour.n2_variance().max(n_sum * ((pool.scaled() >> RATIO_FRACTION_BITS) + 1));
                    assert!(spread >= n_sum && spread <= ceiling + (n_sum >> 28) + 2, "{hour:?}");
                    let p: Vec<u16> =
                        ks.iter().map(|&k| hour.exceed_probability_bps(k, Some(&prior)).unwrap()).collect();
                    assert!(p.windows(2).all(|w| w[0] >= w[1]), "{hour:?}");
                    assert!(p.iter().all(|&x| x <= 10_000) && *p.last().unwrap() == 0, "{hour:?}");
                }
            }
        }
        // The largest spreads, near 2¹²⁶, pinned against an independent big-integer model of the same arithmetic.
        let widest_prior = DispersionPrior { pooled: widest, samples: NonZeroU16::MAX };
        assert_eq!(spread_out.spread(Some(&widest_prior)), 85_070_591_651_006_755_606_092_366_536_704_606_208);
        let pair_prior = DispersionPrior { pooled: PooledDispersion::of(&[pair]).unwrap(), samples: NonZeroU16::MAX };
        assert_eq!(all_max.spread(Some(&pair_prior)), 5_192_138_402_209_835_991_654_632_570_486_774);
    }

    #[test]
    fn shrinking() {
        let prior = NonZeroU32::new(12).unwrap();
        assert_eq!(shrink_weight_bps(0, prior), 0);
        assert_eq!(shrink_weight_bps(12, prior), 5_000);
        assert_eq!(shrink_weight_bps(36, prior), 7_500);
        assert_eq!(shrink_toward_half_bps(9_000, 0, prior), 5_000);
        assert_eq!(shrink_toward_half_bps(9_000, 12, prior), 7_000);
        assert_eq!(shrink_toward_half_bps(1_000, 12, prior), 3_000);
        assert_eq!(shrink_toward_half_bps(1_001, 12, prior), 3_001); // −3999·0.5 = −1999.5 → −1999
        assert_eq!(shrink_toward_half_bps(10_000, u32::MAX, prior), 9_999);
    }
}
