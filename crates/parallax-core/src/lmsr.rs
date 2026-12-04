//! LMSR over up to 8 outcomes. Quantities and b are in collateral base units (1 share pays 1 unit).
//! C(q) = b * ln(sum_i exp(q_i / b)) = b * (m + ln sum exp(q_i/b - m)), so every exponent is <= 0.
//!
//! A trade on outcome i only changes x_i, so the other outcomes are summed once in their own frame:
//! rest = sum_{j != i} exp(x_j - m_rest). Each state (before/after) is then re-based to its *own* max
//! m = max(m_rest, x_i): S = rest * exp(m_rest - m) + exp(x_i - m), which lies in [1, n], so ln S is
//! well-conditioned. (Sharing one max across both states puts a tiny S under the log when x_i jumps,
//! and loses precision.) n+3 exps and 2 lns per trade, all exponents <= 0.
//! Rounding always favours the pool: buys round up, sells round down. Worst-case subsidy = b ln n.

use crate::fixed::{exp_neg, ln, mul, FRAC, ONE};

pub const MAX_OUTCOMES: usize = 8;

/// q/b in Q48 for each outcome, using one reciprocal (one division) for all of them.
fn ratios(b: u64, q: &[u64]) -> [i128; MAX_OUTCOMES] {
    let inv_b: i128 = (1i128 << (2 * FRAC)) / b as i128; // 2^96 / b, so (q * inv_b) >> 48 = q/b in Q48
    core::array::from_fn(|i| if i < q.len() { (q[i] as i128 * inv_b) >> FRAC } else { 0 })
}

/// The other outcomes of a trade on `i`, summed in their own frame: (m_rest, rest).
fn rest_of(xs: &[i128], i: usize) -> (i128, i128) {
    let m_rest =
        xs.iter().enumerate().filter(|&(j, _)| j != i).map(|(_, &x)| x).max().expect("market needs >= 2 outcomes");
    let rest = xs.iter().enumerate().filter(|&(j, _)| j != i).map(|(_, &x)| exp_neg(x - m_rest)).sum();
    (m_rest, rest)
}

/// m + ln S for the state where outcome i sits at x_i, relative to its own max (Q48).
fn state_log_sum(m_rest: i128, rest: i128, x_i: i128) -> i128 {
    let m = m_rest.max(x_i);
    let s = mul(rest, exp_neg(m_rest - m)) + exp_neg(x_i - m);
    m + ln(s)
}

/// Change in C (units, Q48) when outcome `i` goes from q[i] to `qi_new`.
fn cost_delta_q48(b: u64, q: &[u64], i: usize, qi_new: u64) -> i128 {
    let xs = ratios(b, q);
    let xi_new = ratios(b, &[qi_new])[0];
    let (m_rest, rest) = rest_of(&xs[..q.len()], i);
    b as i128 * (state_log_sum(m_rest, rest, xi_new) - state_log_sum(m_rest, rest, xs[i]))
}

/// Bound on |cost_delta_q48 - exact| per unit of b, in Q48 ulps. Measured worst case is 6.5
/// (`delta_error_within_bound`); 32 gives 5x headroom. Directed rounding widens by this before
/// ceil/floor, so the pool never pays more (or charges less) than the exact LMSR curve.
const ERR_ULPS_PER_B: i128 = 32;

/// Collateral units to pay for `shares` of `outcome`: exact cost rounded up.
pub fn buy_cost(b: u64, q: &[u64], outcome: usize, shares: u64) -> u64 {
    let d = cost_delta_q48(b, q, outcome, q[outcome] + shares) + ERR_ULPS_PER_B * b as i128;
    ((d + ONE - 1) >> FRAC) as u64
}

/// Collateral units paid for selling `shares` of `outcome`: exact payout rounded down.
pub fn sell_payout(b: u64, q: &[u64], outcome: usize, shares: u64) -> u64 {
    let new = q[outcome].checked_sub(shares).expect("sell more than outstanding");
    let d = -cost_delta_q48(b, q, outcome, new) - ERR_ULPS_PER_B * b as i128;
    (d.max(0) >> FRAC) as u64
}

/// Instantaneous prices in Q48. Sum is ONE within n ulps.
pub fn prices_q48(b: u64, q: &[u64]) -> [i128; MAX_OUTCOMES] {
    let xs = ratios(b, q);
    let n = q.len();
    let m = xs[..n].iter().copied().max().unwrap();
    let es: [i128; MAX_OUTCOMES] = core::array::from_fn(|i| if i < n { exp_neg(xs[i] - m) } else { 0 });
    let s: i128 = es.iter().sum();
    core::array::from_fn(|i| (es[i] << FRAC) / s)
}

/// Initial quantities so prices equal `probs_bps` (sum 10_000): q_i = b (ln p_i - min_j ln p_j) >= 0.
pub fn initial_q(b: u64, probs_bps: &[u16]) -> [u64; MAX_OUTCOMES] {
    assert_eq!(probs_bps.iter().map(|&p| p as u32).sum::<u32>(), 10_000, "probs must sum to 10000 bps");
    let lns: [i128; MAX_OUTCOMES] =
        core::array::from_fn(|i| if i < probs_bps.len() { ln(((probs_bps[i] as i128) << FRAC) / 10_000) } else { 0 });
    let lo = *lns[..probs_bps.len()].iter().min().unwrap();
    core::array::from_fn(|i| if i < probs_bps.len() { mul(b as i128, lns[i] - lo) as u64 } else { 0 })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ref_cost(b: f64, q: &[f64]) -> f64 {
        let m = q.iter().cloned().fold(f64::MIN, f64::max) / b;
        b * (m + q.iter().map(|x| (x / b - m).exp()).sum::<f64>().ln())
    }

    #[test]
    fn prices_sum_to_one_and_match_target() {
        let probs = [500u16, 1000, 2000, 2500, 2000, 1000, 600, 400];
        let b = 100_000_000;
        let q = initial_q(b, &probs);
        let p = prices_q48(b, &q);
        let sum: i128 = p.iter().sum();
        assert!((sum - ONE).abs() <= 8, "sum off by {}", sum - ONE);
        for (i, &bps) in probs.iter().enumerate() {
            let got = p[i] as f64 / ONE as f64;
            assert!((got - bps as f64 / 10_000.0).abs() < 1e-6, "outcome {i}: {got}");
        }
    }

    #[test]
    fn trades_match_f64_reference() {
        let b = 100_000_000u64;
        let mut q = initial_q(b, &[1250; 8]);
        for (o, s, buy) in [
            (3usize, 7_000_000u64, true),
            (0, 500_000_000, true),
            (0, 3_000_000_000, true),
            (0, 200_000_000, false),
            (7, 50_000_000, true),
            (7, 50_000_000, false),
        ] {
            let qf: Vec<f64> = q.iter().map(|&x| x as f64).collect();
            let mut qa = qf.clone();
            if buy {
                qa[o] += s as f64
            } else {
                qa[o] -= s as f64
            }
            let want = (ref_cost(b as f64, &qa) - ref_cost(b as f64, &qf)).abs();
            let got = if buy { buy_cost(b, &q, o, s) } else { sell_payout(b, &q, o, s) } as f64;
            assert!((got - want).abs() <= 1.0, "o={o} s={s} buy={buy}: {got} vs {want}");
            if buy {
                assert!(got >= want, "buy must round up: {got} < {want}")
            } else {
                assert!(got <= want, "sell must round down: {got} > {want}")
            }
            if buy {
                q[o] += s
            } else {
                q[o] -= s
            }
        }
    }

    #[test]
    fn round_trip_never_profits() {
        let b = 50_000_000u64;
        let mut q = initial_q(b, &[3000, 4000, 2000, 1000]);
        for (o, s) in [(0usize, 3_000_000u64), (2, 11_000_000), (1, 500_000), (3, 40_000_000), (1, 1)] {
            let paid = buy_cost(b, &q, o, s);
            q[o] += s;
            let got = sell_payout(b, &q, o, s);
            q[o] -= s;
            assert!(got <= paid, "buy {paid} sell {got}");
        }
    }

    #[test]
    fn subsidy_bounded_by_b_ln_n() {
        let b = 100_000_000u64;
        let q0 = initial_q(b, &[1250; 8]);
        let mut q = q0;
        let mut paid = 0u64;
        for _ in 0..40 {
            paid += buy_cost(b, &q, 5, 50_000_000);
            q[5] += 50_000_000;
        }
        let loss = (q[5] - q0[5]) as f64 - paid as f64;
        assert!(loss <= b as f64 * 8f64.ln() + 1.0, "loss {loss}");
    }
}

#[cfg(test)]
mod error_bound {
    use super::*;

    /// Justifies ERR_ULPS_PER_B: worst |fixed - f64| of the cost delta over pseudo-random states.
    #[test]
    fn delta_error_within_bound() {
        let mut worst = 0f64;
        let mut seed = 12345u64;
        let mut rnd = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            seed >> 33
        };
        for _ in 0..20000 {
            let n = 2 + (rnd() % 7) as usize;
            let b = 1_000_000 + rnd() % 10_000_000_000;
            let q: Vec<u64> = (0..n).map(|_| rnd() % (b * 40)).collect();
            let i = (rnd() % n as u64) as usize;
            let new = rnd() % (b * 40);
            let d = cost_delta_q48(b, &q, i, new) as f64 / ONE as f64;
            let m = q.iter().cloned().fold(0, u64::max).max(new) as f64 / b as f64;
            let c = |qq: &[f64]| b as f64 * (m + qq.iter().map(|x| (x / b as f64 - m).exp()).sum::<f64>().ln());
            let qf: Vec<f64> = q.iter().map(|&x| x as f64).collect();
            let mut qa = qf.clone();
            qa[i] = new as f64;
            worst = worst.max((d - (c(&qa) - c(&qf))).abs() / b as f64);
        }
        let ulps = worst * ONE as f64;
        assert!(ulps < (ERR_ULPS_PER_B / 2) as f64, "error {ulps:.1} ulps/b leaves < 2x headroom");
    }
}
