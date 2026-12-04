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
mod tests {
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
