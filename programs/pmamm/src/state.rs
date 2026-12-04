use anchor_lang::prelude::*;

/// One adapter market: a pm-AMM market whose authority is the adapter PDA, bound to the oracle round it follows.
/// PDA `[MARKET_SEED, pm_amm_market]`, so the trading side (which knows the pm-AMM market) finds it directly.
#[account]
#[derive(InitSpace, Debug, PartialEq, Eq)]
pub struct Market {
    /// The pm-AMM market this account controls; its `authority` is the adapter PDA.
    pub pm_amm_market: Pubkey,
    /// The oracle feed whose rounds decide the market.
    pub feed: Pubkey,
    /// K: the market resolves YES iff the verifiers' final value is more than K.
    pub threshold: u64,
    /// The oracle round the market follows now. Starts at the round it opened on; moves to the feed's next scheduled
    /// round each time the followed one fails.
    pub round: Pubkey,
    /// `window_start` of `round` (unix seconds). The pm-AMM market's `end_ts` is the first round's window start.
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
