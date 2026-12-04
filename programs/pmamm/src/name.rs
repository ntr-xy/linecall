//! The pm-AMM market name. pm-AMM stores at most 64 bytes, so the on-chain name is the short form of the §5.2
//! question; the full sentence ("Will verifiers observe more than K cars, buses and trucks on <feed> between hh:mm and
//! hh:mm (or the next scheduled window if this one fails)?") is rendered off-chain from the Market and Feed accounts.

use anchor_lang::prelude::*;

/// pm-AMM's `initialize_market` limit on `name` (bytes).
pub const MAX_NAME_LEN: usize = 64;

/// "More than K cars, buses, trucks at HH:MM UTC", HH:MM being the window start. Fits pm-AMM's limit for every K.
pub fn market_name(threshold: u64, window_start: i64) -> String {
    let secs_of_day = window_start.rem_euclid(86_400);
    format!("More than {threshold} cars, buses, trucks at {:02}:{:02} UTC", secs_of_day / 3600, secs_of_day % 3600 / 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_threshold_and_window_start_in_utc() {
        // 2026-12-05T14:20:00Z
        assert_eq!(market_name(35, 1_796_480_400), "More than 35 cars, buses, trucks at 14:20 UTC");
        assert_eq!(market_name(0, 1_796_428_800 + 59), "More than 0 cars, buses, trucks at 00:00 UTC");
    }

    #[test]
    fn fits_pm_amm_for_every_threshold() {
        assert!(market_name(u64::MAX, 86_399).len() <= MAX_NAME_LEN);
    }
}
