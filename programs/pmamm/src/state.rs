use anchor_lang::prelude::*;

/// One adapter market: a pm-AMM market whose authority is the adapter PDA, decided by the oracle round it follows.
/// PDA `[MARKET_SEED, pm_amm_market]`, so the trading side (which knows the pm-AMM market) finds it directly.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Market {
    /// The pm-AMM market this account controls; its `authority` is the adapter PDA.
    pub pm_amm_market: Pubkey,
    /// The oracle feed whose rounds decide the market.
    pub feed: Pubkey,
    /// The spec the market's question is measured under: its first round's `spec_hash`. A round under another spec
    /// is a failed window for this market.
    pub spec_hash: [u8; 32],
    /// K: the market resolves YES iff the verifiers' final value is more than K.
    pub threshold: u64,
    /// Window start (unix seconds) of the round the market follows now: `oracle::state::round_address(feed,
    /// window_start)`. Starts at the round it opened on (the pm-AMM market's `end_ts`) and moves to the feed's next
    /// window each time the followed round fails.
    pub window_start: i64,
    /// Windows followed so far, counting the current one (1 at open).
    pub attempts: u16,
    /// After this many failed windows the market resolves NO.
    pub max_attempts: u16,
    pub status: MarketStatus,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum MarketStatus {
    Unresolved,
    Yes,
    No,
}
