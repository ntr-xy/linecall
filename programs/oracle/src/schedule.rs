//! A feed's windows and its operating hours. Pure functions of the feed's cadence, offset and hour mask (and a
//! time), so clients can mirror them exactly: whether a window is operating, and which operating window comes next,
//! each have one definition here.
//!
//! A feed's windows start at `offset_secs + k · cadence_secs` (unix seconds, any integer k). Its `hours` mask has bit
//! h set when the windows starting in UTC hour h are **operating**: only those get rounds (`open_round` refuses the
//! others), so only those are recorded, counted as failures or as never opened, and followed by markets. A valid mask
//! is non-zero with no bit above 23 ([`is_valid_hours`]).

use core::num::NonZeroU32;

use crate::constants::{HOURS_PER_DAY, SECONDS_PER_DAY, SECONDS_PER_HOUR};
use crate::state::hour_of_day;

/// Every hour of the day operating.
pub const ALL_HOURS: u32 = (1 << HOURS_PER_DAY) - 1;

/// Whether `hours` is a valid operating-hours mask: at least one hour, and no bit above hour 23.
pub fn is_valid_hours(hours: u32) -> bool {
    hours != 0 && hours & !ALL_HOURS == 0
}

/// Whether `hours` suits a feed with this cadence: with a cadence of at most an hour every UTC hour holds a window
/// start, so under any valid mask the next operating window starts within the search horizon of
/// [`operating_window_at_or_after`]; a longer cadence may skip hours (one of a whole number of days starting outside
/// the mask never operates), so it must operate every hour. Checked at registration and on every change of hours.
pub fn hours_fit_cadence(cadence_secs: u32, hours: u32) -> bool {
    hours == ALL_HOURS || i64::from(cadence_secs) <= SECONDS_PER_HOUR
}

/// Whether UTC hour `hour` (0..24) operates under `hours`: its bit is set.
pub fn is_operating_hour(hours: u32, hour: usize) -> bool {
    hour < HOURS_PER_DAY && hours >> hour & 1 == 1
}

/// Whether the window starting at `window_start` is operating under `hours`: its UTC hour operates.
pub fn is_operating(hours: u32, window_start: i64) -> bool {
    is_operating_hour(hours, hour_of_day(window_start))
}

/// The first window on the cadence at or after `t`. `None` if the cadence is 0 (no feed has one) or the window is
/// not an i64.
pub fn window_at_or_after(cadence_secs: u32, offset_secs: u32, t: i64) -> Option<i64> {
    let cadence = i128::from(NonZeroU32::new(cadence_secs)?.get());
    first_at_or_after(cadence, i128::from(offset_secs), i128::from(t)).try_into().ok()
}

fn first_at_or_after(cadence: i128, offset: i128, t: i128) -> i128 {
    t + (offset - t).rem_euclid(cadence)
}

/// The first **operating** window (under `hours`) at or after `t`, looking at the windows that start before
/// `t + SECONDS_PER_DAY + cadence_secs` (the search horizon). `None` if there is none in the horizon, if the cadence
/// is 0, or if the window is not an i64.
///
/// The horizon is what makes the answer exact for every feed: with a cadence of at most an hour, every UTC hour
/// contains a window start, so for any non-empty mask the next operating hour begins within a day of `t` and its
/// first window within one cadence of that; a longer cadence operates every hour ([`hours_fit_cadence`]), so its next
/// window is the next operating one. For other inputs a longer cadence may skip hours: a cadence of a whole number of
/// days starting outside the mask never operates, and one that drifts across the day may operate again only after the
/// horizon; both get `None` (a refusal, never a loop).
///
/// The search steps from a window to the first window of the next UTC hour, so each step advances by at least an
/// hour and at least a cadence: at most `(SECONDS_PER_DAY + cadence) / max(cadence, SECONDS_PER_HOUR) + 1 ≤ 26`
/// steps, whatever the cadence.
pub fn operating_window_at_or_after(cadence_secs: u32, offset_secs: u32, hours: u32, t: i64) -> Option<i64> {
    let cadence = i128::from(NonZeroU32::new(cadence_secs)?.get());
    let offset = i128::from(offset_secs);
    let horizon = i128::from(t) + i128::from(SECONDS_PER_DAY) + cadence;
    let mut window = first_at_or_after(cadence, offset, i128::from(t));
    while window < horizon {
        let start = i64::try_from(window).ok()?;
        if is_operating(hours, start) {
            return Some(start);
        }
        let next_hour = window - window.rem_euclid(i128::from(SECONDS_PER_HOUR)) + i128::from(SECONDS_PER_HOUR);
        window = first_at_or_after(cadence, offset, next_hour);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_796_461_200; // 2026-12-05T09:00:00Z
    const H: i64 = SECONDS_PER_HOUR;
    const DAY: i64 = SECONDS_PER_DAY;

    fn mask(hours: &[u32]) -> u32 {
        hours.iter().fold(0, |m, h| m | 1 << h)
    }

    /// Every window, one by one, within the same horizon: what the search must agree with.
    fn brute_force(cadence: u32, offset: u32, hours: u32, t: i64) -> Option<i64> {
        let mut w = window_at_or_after(cadence, offset, t)?;
        while w < t + DAY + cadence as i64 {
            if is_operating(hours, w) {
                return Some(w);
            }
            w += cadence as i64;
        }
        None
    }

    #[test]
    fn valid_masks_are_non_empty_and_within_the_day() {
        assert!(is_valid_hours(1) && is_valid_hours(1 << 23) && is_valid_hours(ALL_HOURS));
        assert_eq!(ALL_HOURS, 0x00ff_ffff);
        assert!(!is_valid_hours(0) && !is_valid_hours(1 << 24) && !is_valid_hours(ALL_HOURS | 1 << 31));
    }

    #[test]
    fn a_cadence_above_an_hour_must_operate_every_hour() {
        for cadence in [1, 600, 3_599, 3_600] {
            assert!(hours_fit_cadence(cadence, mask(&[9])) && hours_fit_cadence(cadence, ALL_HOURS));
        }
        for cadence in [3_601, 7_200, 86_400, u32::MAX] {
            assert!(hours_fit_cadence(cadence, ALL_HOURS), "{cadence}");
            assert!(
                !hours_fit_cadence(cadence, mask(&[9])) && !hours_fit_cadence(cadence, ALL_HOURS & !1),
                "{cadence}"
            );
        }
    }

    #[test]
    fn a_window_operates_by_the_utc_hour_it_starts_in() {
        let nine = mask(&[9]);
        assert!(is_operating(nine, T0) && is_operating(nine, T0 + H - 1));
        assert!(!is_operating(nine, T0 - 1) && !is_operating(nine, T0 + H));
        assert!(is_operating(mask(&[23]), -1) && is_operating(mask(&[0]), 0));
    }

    #[test]
    fn windows_on_the_cadence() {
        assert_eq!(window_at_or_after(600, 120, T0), Some(T0 + 120));
        assert_eq!(window_at_or_after(600, 120, T0 + 120), Some(T0 + 120));
        assert_eq!(window_at_or_after(600, 120, T0 + 121), Some(T0 + 720));
        assert_eq!(window_at_or_after(600, 0, -1), Some(0));
        assert_eq!(window_at_or_after(0, 0, T0), None);
        assert_eq!(window_at_or_after(600, 0, i64::MAX), None);
        assert_eq!(window_at_or_after(600, 0, i64::MIN), Some(i64::MIN + 8));
    }

    #[test]
    fn the_next_operating_window_skips_hours_outside_the_mask() {
        // 08:00–17:59 UTC, 15-minute cadence offset 5 minutes.
        let day = (8..18).fold(0, |m, h| m | 1 << h);
        let next = |t| operating_window_at_or_after(900, 300, day, t);
        assert_eq!(next(T0), Some(T0 + 300));
        assert_eq!(next(T0 + 300), Some(T0 + 300));
        // The last window of 17:00 is 17:50; after it, 08:05 next day.
        let last = T0 + 8 * H + 3_000;
        assert_eq!(next(last), Some(last));
        assert_eq!(next(last + 1), Some(T0 - H + DAY + 300));
        // From before the day's first hour.
        assert_eq!(next(T0 - 5 * H), Some(T0 - H + 300));
        // Every hour: simply the next window.
        assert_eq!(operating_window_at_or_after(900, 300, ALL_HOURS, last + 1), Some(last + 900));
    }

    #[test]
    fn the_search_is_bounded_and_refuses_a_cadence_that_never_operates() {
        // Daily at 03:00 with only 09:00 operating: never.
        let daily_three = 3 * 3_600;
        assert_eq!(operating_window_at_or_after(86_400, daily_three, mask(&[9]), T0), None);
        assert_eq!(operating_window_at_or_after(2 * 86_400, daily_three, mask(&[9]), T0), None);
        // Daily at 09:00: the next 09:00, a day after a window.
        assert_eq!(operating_window_at_or_after(86_400, 9 * 3_600, mask(&[9]), T0 + 1), Some(T0 + DAY));
        // A cadence drifting one second a day across the day comes back to hour 9 only after ~82 800 windows: beyond
        // the horizon, refused.
        assert_eq!(operating_window_at_or_after(86_399, 0, mask(&[9]), T0), None);
        // Overflow at the end of time is a refusal, not a panic.
        assert_eq!(operating_window_at_or_after(900, 0, ALL_HOURS, i64::MAX - 10), Some(i64::MAX - 7));
        assert_eq!(operating_window_at_or_after(900, 0, ALL_HOURS, i64::MAX - 6), None);
        assert_eq!(operating_window_at_or_after(u32::MAX, 0, ALL_HOURS, i64::MAX), None);
        assert_eq!(operating_window_at_or_after(0, 0, ALL_HOURS, T0), None);
    }

    #[test]
    fn with_a_cadence_up_to_an_hour_every_valid_mask_has_a_next_operating_window_and_the_search_matches_brute_force() {
        // Every single-hour mask (the sparsest), a few wider ones; cadences up to an hour, including ones that do not
        // divide the day; times across a day and a half.
        let masks: Vec<u32> =
            (0..24).map(|h| 1 << h).chain([ALL_HOURS, mask(&[0, 23]), mask(&[5, 6, 7, 20])]).collect();
        for cadence in [1, 7, 59, 300, 600, 899, 900, 1_799, 1_800, 2_161, 3_599, 3_600] {
            let offset = 13 % cadence;
            for &hours in &masks {
                let mut t = T0 - 2 * H - 1;
                while t < T0 + DAY + 12 * H {
                    let found = operating_window_at_or_after(cadence, offset, hours, t);
                    assert!(found.is_some(), "cadence {cadence} hours {hours:#x} t {t}");
                    assert_eq!(
                        found,
                        brute_force(cadence, offset, hours, t),
                        "cadence {cadence} hours {hours:#x} t {t}"
                    );
                    let w = found.unwrap();
                    assert!(w >= t && is_operating(hours, w) && window_at_or_after(cadence, offset, w) == Some(w));
                    t += 3_701;
                }
            }
        }
    }

    #[test]
    fn right_after_an_hour_s_last_window_the_next_one_can_be_more_than_a_day_away() {
        // With one operating hour and a cadence that does not divide the day, the first window of that hour the next
        // day can sit later in the hour than the last one today: more than a day after it, within a day plus a
        // cadence. Checked from one second after every operating window over three days; the offsets include one
        // with a window 10 s into hour 9, where a 3599 s cadence (24 s earlier each day) wraps to 59:45 the next day.
        let mut beyond_a_day = 0;
        for cadence in [59u32, 899, 1_799, 2_161, 3_599] {
            for offset in [0, ((T0 + 10) % cadence as i64) as u32] {
                for hour in [0, 9, 23] {
                    let hours = mask(&[hour]);
                    let mut w = window_at_or_after(cadence, offset, T0 - DAY).unwrap();
                    while w < T0 + 2 * DAY {
                        if is_operating(hours, w) {
                            let next = operating_window_at_or_after(cadence, offset, hours, w + 1);
                            let case = format!("cadence {cadence} offset {offset} hour {hour} after {w}");
                            assert!(next.is_some(), "{case}");
                            assert_eq!(next, brute_force(cadence, offset, hours, w + 1), "{case}");
                            beyond_a_day += usize::from(next.unwrap() >= w + 1 + DAY);
                        }
                        w += cadence as i64;
                    }
                }
            }
        }
        assert!(beyond_a_day > 0, "the case this test is for never came up");
    }

    #[test]
    fn longer_cadences_agree_with_brute_force_within_the_horizon() {
        for cadence in [3_601, 5_400, 7_200, 10_000, 43_200, 86_399, 86_400, 86_401, 200_000] {
            for offset in [0, 1_800, 3_600 * 9 % cadence] {
                for hours in [mask(&[9]), mask(&[0, 12]), ALL_HOURS] {
                    for k in 0..40 {
                        let t = T0 - 3 * DAY + k * 7_919;
                        let found = operating_window_at_or_after(cadence, offset, hours, t);
                        assert_eq!(found, brute_force(cadence, offset, hours, t), "{cadence} {offset} {hours:#x} {t}");
                    }
                }
            }
        }
    }
}
