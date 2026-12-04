//! Parallax pm-AMM adapter (architecture §5.2). Opens pm-AMM markets on oracle rounds with a program PDA as the
//! market authority, and moves the creator fees that third-party trades pay into that PDA on to the verifier reward
//! pool.
//!
//! The authority PDA is system-owned and data-less: pm-AMM's `initialize_market` makes its `authority` signer also the
//! payer of every account it creates, so the PDA must pay while it signs by `invoke_signed`. It holds no standing
//! float: within `open_market` the opener fronts it an upper bound of the cost and the PDA refunds the excess, so the
//! PDA ends every instruction with the balance it started with (normally none) and opening stays permissionless.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, Token, TokenAccount};

pub mod cost;
pub mod name;
pub mod state;

pub use state::{Market, MarketStatus};

declare_id!("7tBzRLqM7uYbix54XXmGxxDYXLXYm4syV1TMUvw3qHBi");

/// pm-AMM's client and CPI bindings from the vendored IDL (`idls/pm_amm.json`). Wrapped in a module only so the lint
/// allowance reaches the generated code, whose CPI wrappers take as many arguments as pm-AMM's instructions do.
#[allow(clippy::too_many_arguments)]
mod bindings {
    use anchor_lang::prelude::*;
    declare_program!(pm_amm);
}
pub use bindings::pm_amm;

/// Seed of the authority PDA: pm-AMM `market.authority` of every adapter market, owner of the creator-fee accounts.
pub const AUTHORITY_SEED: &[u8] = b"authority";
/// Seed of [`Market`] accounts, followed by the pm-AMM market address.
pub const MARKET_SEED: &[u8] = b"market";
/// Collateral of every adapter market: pm-AMM's devnet mock USDC (6 decimals).
pub const COLLATERAL_MINT: Pubkey = pubkey!("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
/// Metaplex Token Metadata, which pm-AMM's `initialize_market` CPIs with the authority PDA as payer.
pub const TOKEN_METADATA_PROGRAM: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
/// Failed windows after which a market resolves NO: three hours of windows at the 10-minute cadence.
pub const MAX_ATTEMPTS: u16 = 18;

#[program]
pub mod pmamm {
    use super::*;

    /// Open a pm-AMM market on an oracle round. `market_id` is pm-AMM's market PDA seed (caller-chosen, so a squatted
    /// id costs only a retry). pm-AMM's `end_ts` is the round's window start, so trading stops when counting starts;
    /// pm-AMM requires it to be more than 300 s away.
    ///
    /// The round's identity (`round`, `feed`, `feed_tag`, `window_start`) and `initial_price_bps` are arguments until
    /// the oracle's Round and Feed layouts land; then they are read from those accounts and the price comes from the
    /// feed's hour-of-day histogram.
    #[allow(clippy::too_many_arguments)]
    pub fn open_market(
        ctx: Context<OpenMarket>,
        market_id: u64,
        round: Pubkey,
        feed: Pubkey,
        feed_tag: String,
        window_start: i64,
        threshold: u64,
        initial_price_bps: u16,
    ) -> Result<()> {
        let name = name::market_name(&feed_tag, threshold, window_start)?;
        let a = &ctx.accounts;
        let authority_seeds: &[&[&[u8]]] = &[&[AUTHORITY_SEED, &[ctx.bumps.authority]]];
        let baseline = a.authority.lamports();
        let fronted = cost::open_cost_bound(&a.rent);
        system_program::transfer(
            CpiContext::new(
                a.system_program.key(),
                system_program::Transfer { from: a.payer.to_account_info(), to: a.authority.to_account_info() },
            ),
            fronted,
        )?;
        pm_amm::cpi::initialize_market(
            CpiContext::new_with_signer(
                a.pm_amm_program.key(),
                pm_amm::cpi::accounts::InitializeMarket {
                    authority: a.authority.to_account_info(),
                    market: a.pm_amm_market.to_account_info(),
                    collateral_mint: a.collateral_mint.to_account_info(),
                    yes_mint: a.yes_mint.to_account_info(),
                    no_mint: a.no_mint.to_account_info(),
                    vault: a.vault.to_account_info(),
                    yes_metadata: a.yes_metadata.to_account_info(),
                    no_metadata: a.no_metadata.to_account_info(),
                    token_metadata_program: a.token_metadata_program.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                    rent: a.rent.to_account_info(),
                },
                authority_seeds,
            ),
            market_id,
            window_start,
            name,
            initial_price_bps,
        )?;

        // pm-AMM only debits its payer, and never more than it holds: baseline <= left <= baseline + fronted.
        let left = a.authority.lamports();
        let rent_paid = baseline + fronted - left;
        system_program::transfer(
            CpiContext::new_with_signer(
                a.system_program.key(),
                system_program::Transfer { from: a.authority.to_account_info(), to: a.payer.to_account_info() },
                authority_seeds,
            ),
            left - baseline,
        )?;

        let pm_amm_market = a.pm_amm_market.key();
        ctx.accounts.market.set_inner(Market {
            pm_amm_market,
            feed,
            threshold,
            round,
            window_start,
            attempts: 1,
            max_attempts: MAX_ATTEMPTS,
            status: MarketStatus::Unresolved,
            bump: ctx.bumps.market,
        });
        emit!(MarketOpened {
            market: ctx.accounts.market.key(),
            pm_amm_market,
            market_id,
            feed,
            round,
            window_start,
            threshold,
            max_attempts: MAX_ATTEMPTS,
            initial_price_bps,
            rent_paid,
        });
        Ok(())
    }

    /// Move every creator fee held in one of the authority PDA's collateral token accounts to the verifier reward
    /// pool. Permissionless.
    pub fn sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
        let amount = ctx.accounts.fee_account.amount;
        require!(amount > 0, AdapterError::NothingToSweep);
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.fee_account.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.authority.to_account_info(),
                },
                &[&[AUTHORITY_SEED, &[ctx.bumps.authority]]],
            ),
            amount,
        )?;
        emit!(FeesSwept {
            fee_account: ctx.accounts.fee_account.key(),
            destination: ctx.accounts.destination.key(),
            amount,
        });
        Ok(())
    }
}

#[derive(Accounts)]
pub struct OpenMarket<'info> {
    /// Pays the adapter Market's rent and, through the authority PDA, everything pm-AMM's `initialize_market` takes.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [AUTHORITY_SEED], bump)]
    pub authority: SystemAccount<'info>,
    #[account(
        init,
        payer = payer,
        space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, pm_amm_market.key().as_ref()],
        bump
    )]
    pub market: Account<'info, Market>,
    /// CHECK: created by pm-AMM, which checks it is its market PDA for `market_id`.
    #[account(mut)]
    pub pm_amm_market: UncheckedAccount<'info>,
    /// CHECK: address pinned here; pm-AMM checks it is a mint.
    #[account(address = COLLATERAL_MINT)]
    pub collateral_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM (PDA of the market).
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM (PDA of the market).
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: created by pm-AMM (PDA of the market).
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: created by Metaplex through pm-AMM, which derives and checks it.
    #[account(mut)]
    pub yes_metadata: UncheckedAccount<'info>,
    /// CHECK: created by Metaplex through pm-AMM, which derives and checks it.
    #[account(mut)]
    pub no_metadata: UncheckedAccount<'info>,
    /// CHECK: pinned here, so the PDA's signature (and the SOL fronted to it) only ever reaches Metaplex.
    #[account(address = TOKEN_METADATA_PROGRAM)]
    pub token_metadata_program: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, pm_amm::program::PmAmm>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct SweepFees<'info> {
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: SystemAccount<'info>,
    /// Where swaps paid the creator fee: any collateral token account the PDA owns (pm-AMM accepts any).
    #[account(mut, token::mint = COLLATERAL_MINT, token::authority = authority)]
    pub fee_account: Account<'info, TokenAccount>,
    /// The verifier reward pool's collateral account. Not yet bound to the pool: that constraint lands with the
    /// oracle's reward-pool account, and the program is not deployed before it does.
    #[account(mut, token::mint = COLLATERAL_MINT)]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct MarketOpened {
    pub market: Pubkey,
    pub pm_amm_market: Pubkey,
    pub market_id: u64,
    pub feed: Pubkey,
    pub round: Pubkey,
    pub window_start: i64,
    pub threshold: u64,
    pub max_attempts: u16,
    pub initial_price_bps: u16,
    /// Lamports pm-AMM's `initialize_market` took, paid by the opener through the authority PDA.
    pub rent_paid: u64,
}

#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct FeesSwept {
    pub fee_account: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
}

#[error_code]
pub enum AdapterError {
    #[msg("the fee account holds no creator fees")]
    NothingToSweep,
    #[msg("a feed tag is 1 to 8 ASCII letters, digits or '-'")]
    InvalidFeedTag,
    #[msg("the threshold is above name::MAX_THRESHOLD")]
    ThresholdTooLarge,
}
