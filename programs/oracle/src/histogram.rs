//! Hour-of-day histogram: recording finalized rounds, and the integer quantities consumers derive from it (expected
//! value, spread, and how far to trust them). Pure functions, usable by market programs through this crate.
//!
//! A market's opening probability from history is shrunk toward 50% while its hour has few samples:
//! `p' = 50% + (p − 50%) · w`, with weight `w = n / (n + prior)` for `n` samples and a consumer-chosen `prior`
//! (the number of samples at which history counts half).

use core::num::NonZeroU32;

use crate::constants::{BPS, MAX_VALUE};
use crate::state::HourStats;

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

impl HourStats {
    /// `P(value > threshold)` in basis points, from this hour's samples. `None` without samples.
    ///
    /// Normal approximation with a continuity correction, `Q((threshold + ½ − mean) / σ)`, where the variance is
    /// at least the mean (counts are at least as dispersed as a Poisson process; this also keeps σ > 0 unless every
    /// sample is 0). In integers, with n samples, S = Σx, T = Σx²:
    /// `z = ((2·threshold + 1)·n − 2S) / (2·√max(n·T − S², n·S))`, truncated to thousandths, and `Q` interpolated
    /// from a table at steps of 0.1.
    pub fn exceed_probability_bps(&self, threshold: u64) -> Option<u16> {
        if self.samples == 0 {
            return None;
        }
        let n = self.samples as u128;
        let sum = self.sum as u128;
        let spread = (n * self.sum_sq - sum * sum).max(n * sum);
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
        assert_eq!(HourStats::default().exceed_probability_bps(10), None);
        // n = 2, S = 90, T = 4500: n·T − S² = 900 ≥ n·S = 180, so 2·√ = 60.
        let s = stats(&[30, 60]);
        assert_eq!(s.exceed_probability_bps(45), Some(4_869)); // z = 2/60 → 0.033
        assert_eq!(s.exceed_probability_bps(44), Some(5_131)); // z = −0.033
        assert_eq!(s.exceed_probability_bps(60), Some(1_512)); // z = 62/60 → 1.033
        assert_eq!(s.exceed_probability_bps(1_000), Some(0));
        assert_eq!(s.exceed_probability_bps(0), Some(9_984)); // z = −178/60 → −2.966: 10000 − (19 − 6·0.66)
                                                              // The variance floor: identical samples still spread like a Poisson count (σ² = mean = 49).
        let flat = stats(&[49, 49, 49, 49]);
        assert_eq!(flat.exceed_probability_bps(48), Some(5_000 + 398 * 71 / 100)); // z = −4/56 → −0.071
        assert_eq!(stats(&[0, 0]).exceed_probability_bps(0), Some(0));
        // Extreme thresholds are far in the tail, not wrapped back toward the middle.
        assert_eq!(s.exceed_probability_bps(u64::MAX), Some(0));
        assert_eq!(s.exceed_probability_bps(u64::MAX / 2), Some(0));
        assert_eq!(stats(&[MAX_VALUE, MAX_VALUE - 1]).exceed_probability_bps(0), Some(10_000));
        let crowded = HourStats { samples: u32::MAX, failures: 0, sum: 1, sum_sq: 1 };
        assert_eq!(crowded.exceed_probability_bps(u64::MAX), Some(0));
        for k in WRAP_THRESHOLDS {
            assert_eq!(crowded.exceed_probability_bps(k), Some(0), "{k}");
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
            let p: Vec<u16> = ks.iter().map(|&k| hour.exceed_probability_bps(k).unwrap()).collect();
            assert!(p.windows(2).all(|w| w[0] >= w[1]), "{hour:?}");
            assert!(p.iter().all(|&x| x <= 10_000));
            assert_eq!(*p.last().unwrap(), 0);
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
