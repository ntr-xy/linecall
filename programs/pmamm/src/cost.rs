//! What opening a pm-AMM market costs its payer, bounded from above.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, TokenAccount};

/// pm-AMM `Market::LEN` (sparkfun-labs/pm-amm @ d5b407b, `state.rs`).
const PM_AMM_MARKET_LEN: usize = 443;
/// Metaplex Token Metadata `MAX_METADATA_LEN`: the most a metadata account is allocated.
const MAX_METADATA_LEN: usize = 679;
/// Metaplex's protocol fee, collected into each metadata account it creates.
const METAPLEX_CREATE_FEE: u64 = 10_000_000;

/// An upper bound on the lamports pm-AMM's `initialize_market` takes from its payer, with the pinned pm-AMM and
/// Metaplex binaries (`fixtures/programs.json`): rent for the market, both outcome mints, the vault and both metadata
/// accounts, plus Metaplex's fee on each metadata account. The opener fronts this to the authority PDA and gets back
/// whatever the CPI did not take, so if a pinned program starts charging more, opening fails rather than drawing on
/// anything else.
pub fn open_cost_bound(rent: &Rent) -> u64 {
    [PM_AMM_MARKET_LEN, Mint::LEN, Mint::LEN, TokenAccount::LEN, MAX_METADATA_LEN, MAX_METADATA_LEN]
        .into_iter()
        .map(|len| rent.minimum_balance(len))
        .sum::<u64>()
        + 2 * METAPLEX_CREATE_FEE
}
