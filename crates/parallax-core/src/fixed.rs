//! Deterministic fixed-point exp/ln for SBF. Q48 binary fixed point stored in i128.
//!
//! SBF emulates 128-bit division in software (it dominated a 1e18-decimal design: ~180k CU per 8-bucket trade).
//! So the hot path has no division: multiply is a shift, series coefficients are precomputed constants
//! evaluated by Horner's rule, and range reduction uses multiplication by 1/ln2.

pub const FRAC: u32 = 48;
pub const ONE: i128 = 1 << FRAC;
/// ln 2 in Q48.
pub const LN2: i128 = 195_103_586_505_167;
/// 1/ln 2 in Q48.
pub const INV_LN2: i128 = 406_082_553_034_800;
/// sqrt(2) in Q48.
pub const SQRT2: i128 = 398_065_729_532_861;

#[inline(always)]
pub fn mul(a: i128, b: i128) -> i128 {
    (a * b) >> FRAC
}

/// 1/n! in Q48, n = 0..=13. |r| <= ln2/2 makes the n=14 term < 2^-50.
const EXP_C: [i128; 14] = [
    281_474_976_710_656,
    281_474_976_710_656,
    140_737_488_355_328,
    46_912_496_118_443,
    11_728_124_029_611,
    2_345_624_805_922,
    390_937_467_654,
    55_848_209_665,
    6_981_026_208,
    775_669_579,
    77_566_958,
    7_051_542,
    587_628,
    45_202,
];

/// 1/(2j+1) in Q48, j = 0..=9. |u| <= 3 - 2 sqrt2 (z in [1/sqrt2, sqrt2)) makes the j=10 term < 2^-52.
const ATANH_C: [i128; 10] = [
    281_474_976_710_656,
    93_824_992_236_885,
    56_294_995_342_131,
    40_210_710_958_665,
    31_274_997_412_295,
    25_588_634_246_423,
    21_651_921_285_435,
    18_764_998_447_377,
    16_557_351_571_215,
    14_814_472_458_456,
];

/// exp(x) in Q48 for x <= 0. Below -32, exp(x) < 2^-46 and the result is 0.
pub fn exp_neg(x: i128) -> i128 {
    debug_assert!(x <= 0, "exp_neg domain");
    if x < -32 * ONE {
        return 0;
    }
    // x = r - k ln2 with k = round(-x / ln2), |r| <= ln2/2 (up to rounding of INV_LN2)
    let k = (mul(-x, INV_LN2) + ONE / 2) >> FRAC;
    let r = x + k * LN2;
    let mut p = EXP_C[13];
    for c in EXP_C[..13].iter().rev() {
        p = mul(p, r) + c;
    }
    p >> k
}

/// ln(y) in Q48 for y > 0.
pub fn ln(y: i128) -> i128 {
    debug_assert!(y > 0, "ln domain");
    // y = z * 2^k with z in [1/sqrt2, sqrt2)
    let msb = 127 - y.leading_zeros() as i128; // position of the top bit
    let mut k = msb - FRAC as i128;
    let mut z = if k >= 0 { y >> k } else { y << -k };
    if z >= SQRT2 {
        z >>= 1;
        k += 1;
    }
    // ln z = 2 atanh(u), u = (z-1)/(z+1): the one division
    let u = ((z - ONE) << FRAC) / (z + ONE);
    let u2 = mul(u, u);
    let mut p = ATANH_C[9];
    for c in ATANH_C[..9].iter().rev() {
        p = mul(p, u2) + c;
    }
    k * LN2 + 2 * mul(u, p)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn f(x: i128) -> f64 {
        x as f64 / ONE as f64
    }
    fn q(x: f64) -> i128 {
        (x * ONE as f64).round() as i128
    }

    #[test]
    fn constants() {
        assert_eq!(LN2, q(2f64.ln()));
        assert_eq!(INV_LN2, q(1.0 / 2f64.ln()));
        assert_eq!(SQRT2, q(2f64.sqrt()));
        let mut fact = 1f64;
        for (n, &c) in EXP_C.iter().enumerate() {
            if n > 0 {
                fact *= n as f64;
            }
            assert_eq!(c, q(1.0 / fact), "EXP_C[{n}]");
        }
        for (j, &c) in ATANH_C.iter().enumerate() {
            assert_eq!(c, q(1.0 / (2 * j + 1) as f64), "ATANH_C[{j}]");
        }
    }

    #[test]
    fn exp_matches_f64() {
        for i in 0..=3200 {
            let x = -(i as f64) * 0.01;
            let got = f(exp_neg(q(x)));
            let want = x.exp();
            assert!((got - want).abs() <= 2e-14, "exp({x}) = {got}, want {want}");
        }
    }

    #[test]
    fn ln_matches_f64() {
        for i in 1..=4000 {
            let y = i as f64 * 0.005;
            let got = f(ln(q(y)));
            let want = y.ln();
            assert!((got - want).abs() <= 2e-13, "ln({y}) = {got}, want {want}");
        }
    }
}
