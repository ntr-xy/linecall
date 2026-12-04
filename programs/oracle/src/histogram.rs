//! Hour-of-day histogram: recording finalized rounds, and the integer quantities consumers derive from it (expected
//! value, spread, and how far to trust them). Pure functions, usable by market programs through this crate.
//!
//! Two shrinkages, both empirical Bayes with a consumer-chosen prior weight counted in samples:
//! - the **variance** of an hour (few samples make it noisy) is shrunk toward the feed's pooled within-hour variance
//!   ([`PooledVariance`], [`VariancePrior`]) before the normal approximation ([`HourStats::exceed_probability_bps`]);
//! - the resulting **probability** is shrunk toward 50% while the hour has few samples, for the uncertainty in the
//!   hour's mean: `p' = 50% + (p − 50%) · w`, with weight `w = n / (n + prior)` for `n` samples
//!   ([`shrink_toward_half_bps`]).

use core::num::NonZeroU32;

use crate::constants::{BPS, MAX_VALUE};
use crate::state::HourStats;

/// Fractional bits of [`PooledVariance`]: it is kept in units of 2⁻²⁶ value². 26 is the most that keeps the pool's
/// numerator in a u128 for any histogram (24 hours of up to 2³² − 1 samples of values up to `MAX_VALUE`; see
/// [`PooledVariance::of`]).
pub const POOL_FRACTION_BITS: u32 = 26;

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

/// `Q(z)` in basis points for `z = z_milli / 1000 ≥ 0`: linear interpolation in [`NORMAL_TAIL_BPS`], rounded down.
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

/// A feed's pooled within-hour variance: `Σ_h SS_h / Σ_h (n_h − 1)` over its hours with at least two samples, where
/// `SS_h = T_h − S_h² / n_h` is hour h's sum of squared deviations from its own mean (n samples, S = Σx, T = Σx²).
/// It measures how much a value varies around its hour's mean, with the differences between hours' means taken out.
/// Kept in units of 2^-[`POOL_FRACTION_BITS`] value², rounded down.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PooledVariance {
    scaled: u128,
}

impl PooledVariance {
    /// The pool of `hours`. `None` when no hour has two samples (no within-hour variance has been observed).
    ///
    /// Each hour's `SS_h · 2²⁶` is rounded down, then their sum divided by the degrees of freedom, rounded down: the
    /// pool is low by less than `(24 / Σ(n_h − 1) + 1) · 2⁻²⁶` value². Bounds, for values ≤ `MAX_VALUE` < 2³² and
    /// n_h < 2³²: `n·T − S² = n²·variance < 2¹²⁸`; `SS_h ≤ n·MAX_VALUE²/4 < 2⁹⁴`, so `SS_h · 2²⁶ < 2¹²⁰` and the sum
    /// of 24 hours < 2¹²⁵.
    pub fn of(hours: &[HourStats]) -> Option<Self> {
        let (mut ss_scaled, mut dof) = (0u128, 0u128);
        for hour in hours.iter().filter(|h| h.samples >= 2) {
            let n = hour.samples as u128;
            let sum = hour.sum as u128;
            // n·T − S² = n·SS_h; then ⌊n·SS_h · 2^F / n⌋ without forming n·SS_h · 2^F.
            let n2_var = n * hour.sum_sq - sum * sum;
            ss_scaled += ((n2_var / n) << POOL_FRACTION_BITS) + ((n2_var % n) << POOL_FRACTION_BITS) / n;
            dof += n - 1;
        }
        (dof > 0).then(|| Self { scaled: ss_scaled / dof })
    }

    /// The pooled variance in units of 2^-[`POOL_FRACTION_BITS`] value². At most `MAX_VALUE² / 2 · 2²⁶ < 2⁸⁹`: a
    /// ratio of sums is at most the largest hour's ratio `SS_h / (n_h − 1)`, a sample variance, which for values in
    /// `0..=MAX_VALUE` is at most `MAX_VALUE² · n / (4(n − 1)) ≤ MAX_VALUE² / 2`.
    pub fn scaled(&self) -> u128 {
        self.scaled
    }
}

/// What an hour's variance is shrunk toward, and how hard: `pooled` weighs as much as `samples` samples of the hour.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VariancePrior {
    pub pooled: PooledVariance,
    pub samples: NonZeroU32,
}

impl VariancePrior {
    /// `n²·V` rounded down, where `V = (n·var + k·pool) / (n + k)` is the hour's population variance `var` shrunk
    /// toward the pool with weight `k = samples` against its own `n` samples, and `n2_var = n²·var` (exact).
    ///
    /// With `W = ⌊n²·pool⌋`: `n²·V = (n·n2_var + k·W) / (n + k) = n2_var + k·(W − n2_var) / (n + k)`, computed in that
    /// last form so nothing overflows: `W < n²·MAX_VALUE²/2 < 2¹²⁷`, `n2_var < 2¹²⁶`, and `k·Δ/(n + k)` is taken as
    /// `k·⌊Δ/m⌋ + ⌊k·(Δ mod m)/m⌋`. Rounded down at W and once more at the end: low by less than 2.
    fn shrink(&self, n: u128, n2_var: u128) -> u128 {
        let k = self.samples.get() as u128;
        let m = n + k;
        let pool = self.pooled.scaled;
        // ⌊n² · pool / 2^F⌋ as ⌊n² / 2^F⌋·pool + ⌊(n² mod 2^F)·pool / 2^F⌋ (< 2³⁸·2⁸⁹ and < 2²⁶·2⁸⁹).
        let n2 = n * n;
        let w =
            (n2 >> POOL_FRACTION_BITS) * pool + (((n2 & ((1 << POOL_FRACTION_BITS) - 1)) * pool) >> POOL_FRACTION_BITS);
        // ⌊k·Δ/m⌋ and the remainder of k·Δ over m, for Δ < 2¹²⁷: k·⌊Δ/m⌋ ≤ Δ since k < m, k·(Δ mod m) < k·m < 2⁶⁵.
        let times_k_over_m = |delta: u128| {
            let (quotient, rest) = (delta / m, k * (delta % m));
            (k * quotient + rest / m, rest % m)
        };
        if w >= n2_var {
            n2_var + times_k_over_m(w - n2_var).0
        } else {
            // Rounded down: subtract the ceiling.
            let (floor, remainder) = times_k_over_m(n2_var - w);
            n2_var - floor - u128::from(remainder != 0)
        }
    }
}

impl HourStats {
    /// `n²·σ²`: n² times the variance the normal approximation uses. The hour's own population variance, shrunk
    /// toward `prior` when there is one ([`VariancePrior`]; without one, the hour's own), and at least the mean:
    /// counts are at least as dispersed as a Poisson process (this also keeps σ > 0 unless every sample is 0). In
    /// integers, with n samples, S = Σx, T = Σx²: `max(shrunk(n·T − S²), n·S)`, rounded down. `n ≥ 1`.
    fn spread(&self, prior: Option<&VariancePrior>) -> u128 {
        let n = self.samples as u128;
        let sum = self.sum as u128;
        let own = n * self.sum_sq - sum * sum;
        let shrunk = match prior {
            Some(prior) => prior.shrink(n, own),
            None => own,
        };
        shrunk.max(n * sum)
    }

    /// `P(value > threshold)` in basis points, from this hour's samples and the variance `prior`. `None` without
    /// samples.
    ///
    /// Normal approximation with a continuity correction, `Q((threshold + ½ − mean) / σ)`, with σ² the hour's variance
    /// shrunk toward the prior and floored at the mean (see `spread`). In integers:
    /// `z = ((2·threshold + 1)·n − 2S) / (2·√spread)`, with the square root and then z truncated to thousandths, and
    /// `Q` interpolated from a table at steps of 0.1. Rounding: σ² and σ only ever round down (by less than 2/n² value²
    /// plus the pool's own rounding, and below one unit of `n·σ`), which moves |z| up, while z's truncation moves it
    /// down by less than 0.001.
    ///
    /// The variance prior is for the hour's few samples, in its spread; it says nothing about how far the hour's mean
    /// can be trusted, which is [`shrink_toward_half_bps`]'s part.
    pub fn exceed_probability_bps(&self, threshold: u64, prior: Option<&VariancePrior>) -> Option<u16> {
        if self.samples == 0 {
            return None;
        }
        let n = self.samples as u128;
        let sum = self.sum as u128;
        let spread = self.spread(prior);
        let num = (2 * threshold as i128 + 1) * n as i128 - 2 * sum as i128;
        let den = 2 * spread.isqrt();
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

    fn prior(hours: &[HourStats]) -> VariancePrior {
        VariancePrior { pooled: PooledVariance::of(hours).unwrap(), samples: NonZeroU32::new(12).unwrap() }
    }

    #[test]
    fn the_pool_and_the_shrunk_variance_by_hand() {
        // Hour A [30, 60]: n = 2, S = 90, T = 4500, n·T − S² = 900, SS = 450, population variance 225.
        // Hour B [40, 44, 48, 52]: n = 4, S = 184, T = 8544, n·T − S² = 320, SS = 80, population variance 20.
        // Hour C [7]: one sample, no within-hour variance; empty hours likewise count for nothing.
        let (a, b) = (stats(&[30, 60]), stats(&[40, 44, 48, 52]));
        let hours = [a, b, stats(&[7]), HourStats::default()];
        // Pool = (450 + 80) / (1 + 3) = 132.5 value², exactly 132.5 · 2²⁶ here.
        let pool = PooledVariance::of(&hours).unwrap();
        assert_eq!(pool.scaled(), 8_891_924_480);
        assert_eq!(pool.scaled(), 265 << (POOL_FRACTION_BITS - 1));
        let prior = prior(&hours);
        // A: V = (2·225 + 12·132.5) / 14 = 145.714…; n²·V = 582.857… → 582 (floor n·S = 180 does not bind).
        assert_eq!(a.spread(Some(&prior)), 582);
        assert_eq!(a.spread(None), 900);
        // B: V = (4·20 + 12·132.5) / 16 = 104.375; n²·V = 1670 exactly (floor n·S = 736).
        assert_eq!(b.spread(Some(&prior)), 1_670);
        // P(A > 60): z = (2·60 + 1)·2 − 180 = 62 over 2·⌊√582⌋ = 48 → 1.291: 1151 − 183·0.91 = 985 bps (exactly:
        // σ = 12.07, z = 1.284, Q = 996). Unshrunk it was z = 62/60 → 1512 bps.
        assert_eq!(a.exceed_probability_bps(60, Some(&prior)), Some(985));
        assert_eq!(a.exceed_probability_bps(60, None), Some(1_512));
    }

    #[test]
    fn a_wild_hour_with_three_samples_is_pulled_toward_the_pool() {
        // Hour 9 [0, 100, 200]: SS = 20000, population variance 6666.7. 23 calm hours [95, 100, 105]: SS = 50 each.
        let wild = stats(&[0, 100, 200]);
        let calm = stats(&[95, 100, 105]);
        let mut hours = [calm; 24];
        hours[9] = wild;
        // Pool = (20000 + 23·50) / (24·2) = 440.625 value².
        let prior = prior(&hours);
        assert_eq!(prior.pooled.scaled(), 29_569_843_200); // 440.625 · 2²⁶

        // V = (3·6666.7 + 12·440.625) / 15 = 1685.83 (σ 41.1, was 81.6). n²·V: W = ⌊9·440.625⌋ = 3965,
        // 60000 − ⌈12·56035/15⌉ = 60000 − 44828 = 15172 (exactly 15172.5).
        assert_eq!(wild.spread(Some(&prior)), 15_172);
        // P(> 150): z = (301·3 − 600) / (2·⌊√15172⌋) = 303/246 → 1.231: 1151 − 183·0.31 = 1095 bps. With the hour's own
        // variance: 303 / (2·⌊√60000⌋) = 303/488 → 0.620: 2743 − 323·0.2 = 2679 bps.
        assert_eq!(wild.exceed_probability_bps(150, Some(&prior)), Some(1_095));
        assert_eq!(wild.exceed_probability_bps(150, None), Some(2_679));
        // A calm hour's variance (16.7) is pulled up toward the pool: W = 3965, 150 + ⌊12·3815/15⌋ = 3202.
        assert_eq!(calm.spread(Some(&prior)), 3_202);
    }

    #[test]
    fn without_two_samples_in_any_hour_there_is_no_pool() {
        assert_eq!(PooledVariance::of(&[HourStats::default(); 24]), None);
        assert_eq!(PooledVariance::of(&[stats(&[7]), stats(&[9]), HourStats::default()]), None);
        assert!(PooledVariance::of(&[stats(&[7]), stats(&[9, 9])]).is_some());
        // Two equal samples: a pool of 0, which pulls the hour's variance down, never below the Poisson floor:
        // 900 − ⌈12·900/14⌉ = 128 < n·S = 180.
        let flat = stats(&[49, 49]);
        let zero = prior(&[flat]);
        assert_eq!(zero.pooled.scaled(), 0);
        assert_eq!(stats(&[30, 60]).spread(Some(&zero)), 180);
        assert_eq!(flat.spread(Some(&zero)), 2 * 98);
    }

    /// Histograms at the limits: 2³² − 1 samples per hour of values in {0, MAX_VALUE}.
    #[test]
    fn the_pool_and_the_shrink_stay_in_range_at_max_value() {
        let m = MAX_VALUE as u128;
        let n = u32::MAX;
        let half = (n / 2) as u128; // values MAX_VALUE; the rest 0
        let spread_out = HourStats { samples: n, failures: 0, sum: (half * m) as u64, sum_sq: half * m * m };
        let pair = stats(&[0, MAX_VALUE]); // sample variance MAX_VALUE²/2: the largest a pool can be
        let all_max = HourStats { samples: n, failures: 0, sum: (n as u128 * m) as u64, sum_sq: n as u128 * m * m };
        let crowded = HourStats { samples: n, failures: 0, sum: 1, sum_sq: 1 };

        // The largest pool numerator: every hour at n·MAX²/4.
        let widest = PooledVariance::of(&[spread_out; 24]).unwrap();
        let ss = (n as u128 * (spread_out.sum_sq) - (spread_out.sum as u128).pow(2)) / n as u128;
        assert_eq!(widest.scaled(), (ss << POOL_FRACTION_BITS) / (n as u128 - 1));
        // The largest pool: MAX_VALUE²/2.
        let largest = PooledVariance::of(&[pair]).unwrap();
        assert_eq!(largest.scaled(), (m * m / 2) << POOL_FRACTION_BITS | 1 << (POOL_FRACTION_BITS - 1));

        let ks = sampled_thresholds();
        for pool in [widest, largest, PooledVariance::of(&[crowded]).unwrap()] {
            for samples in [NonZeroU32::new(12).unwrap(), NonZeroU32::MAX] {
                let prior = VariancePrior { pooled: pool, samples };
                for hour in [spread_out, pair, all_max, crowded, stats(&[1])] {
                    let spread = hour.spread(Some(&prior));
                    // Between the hour's own and n² times the pool (a weighted mean of the two), less rounding.
                    let (own, w) =
                        (hour.spread(None), (hour.samples as u128).pow(2) * (pool.scaled() >> POOL_FRACTION_BITS));
                    assert!(
                        spread + 2 >= own.min(w) && spread <= own.max(w + (hour.samples as u128).pow(2)),
                        "{hour:?}"
                    );
                    let p: Vec<u16> =
                        ks.iter().map(|&k| hour.exceed_probability_bps(k, Some(&prior)).unwrap()).collect();
                    assert!(p.windows(2).all(|w| w[0] >= w[1]), "{hour:?}");
                    assert!(p.iter().all(|&x| x <= 10_000) && *p.last().unwrap() == 0, "{hour:?}");
                }
            }
        }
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
