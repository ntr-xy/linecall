//! The pm-AMM market name, the short form of the §5.2 question ("Will verifiers observe more than K cars, buses and
//! trucks on <feed> between hh:mm and hh:mm (or the next scheduled window if this one fails)?"), which is rendered in
//! full off-chain from the Market and Feed accounts.
//!
//! pm-AMM keeps 64 bytes of name, and names the outcome tokens "YES - <name>" / "NO - <name>" cut to Metaplex's 32
//! bytes, which is what wallets show. So the name leads with what tells markets apart (the feed tag, K and the window
//! start), and that lead fits in the 26 bytes a YES token name keeps of it.

use anchor_lang::prelude::*;

use crate::AdapterError;

/// pm-AMM's `initialize_market` limit on `name` (bytes).
pub const MAX_NAME_LEN: usize = 64;
/// Metaplex's limit on a token name (bytes); pm-AMM truncates "YES - <name>" to it.
pub const MAX_TOKEN_NAME_LEN: usize = 32;
/// Longest feed tag: ASCII letters, digits and '-'.
pub const MAX_FEED_TAG_LEN: usize = 8;
/// Largest K: five digits, so the lead "<tag> >K at HH:MMZ" survives the token-name cut for every feed tag.
pub const MAX_THRESHOLD: u64 = 99_999;

/// "<tag> >K at HH:MMZ: cars, buses, trucks (or next window)", HH:MM being the window start in UTC.
pub fn market_name(feed_tag: &str, threshold: u64, window_start: i64) -> Result<String> {
    require!(
        (1..=MAX_FEED_TAG_LEN).contains(&feed_tag.len())
            && feed_tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'),
        AdapterError::InvalidFeedTag
    );
    require!(threshold <= MAX_THRESHOLD, AdapterError::ThresholdTooLarge);
    let secs_of_day = window_start.rem_euclid(86_400);
    let (hh, mm) = (secs_of_day / 3600, secs_of_day % 3600 / 60);
    Ok(format!("{feed_tag} >{threshold} at {hh:02}:{mm:02}Z: cars, buses, trucks (or next window)"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-05T14:20:00Z
    const WINDOW: i64 = 1_796_480_400;

    #[test]
    fn leads_with_the_feed_tag_threshold_and_window_start_in_utc() {
        assert_eq!(
            market_name("SHJ1", 35, WINDOW).unwrap(),
            "SHJ1 >35 at 14:20Z: cars, buses, trucks (or next window)"
        );
        // 59 s past midnight on the same day.
        assert!(market_name("J", 0, 1_796_428_859).unwrap().starts_with("J >0 at 00:00Z: "));
    }

    #[test]
    fn the_lead_survives_the_token_name_cut_and_the_name_fits_pm_amm() {
        let tag = "ABCD-FGH";
        assert_eq!(tag.len(), MAX_FEED_TAG_LEN);
        let name = market_name(tag, MAX_THRESHOLD, 86_399).unwrap();
        assert!(name.len() <= MAX_NAME_LEN, "{} bytes", name.len());
        for side in ["YES", "NO"] {
            let token = format!("{side} - {name}");
            assert!(token[..MAX_TOKEN_NAME_LEN].starts_with(&format!("{side} - ABCD-FGH >99999 at 23:59Z")));
        }
    }

    #[test]
    fn rejects_feed_tags_and_thresholds_that_would_not_survive() {
        let tag_error = Err(AdapterError::InvalidFeedTag.into());
        for tag in ["", "ABCDEFGHI", "SH J", "SHJ:", "é"] {
            assert_eq!(market_name(tag, 35, WINDOW), tag_error, "{tag:?}");
        }
        assert_eq!(market_name("SHJ1", MAX_THRESHOLD + 1, WINDOW), Err(AdapterError::ThresholdTooLarge.into()));
    }
}
