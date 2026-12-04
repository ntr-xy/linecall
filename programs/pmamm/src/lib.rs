//! Parallax pm-AMM adapter (architecture §5.2). Opens pm-AMM markets on oracle rounds with a program PDA as the
//! market authority, resolves them from the oracle's Round accounts (read directly, never CPI'd; a failed window rolls
//! the market to the feed's next one), and moves the creator fees that third-party trades pay into that PDA on to the
//! oracle's reward vault.
//!
//! The authority PDA is system-owned and data-less: pm-AMM's `initialize_market` makes its `authority` signer also the
//! payer of every account it creates, so the PDA must pay while it signs by `invoke_signed`. It holds no standing
//! float: within `open_market` the opener fronts it an upper bound of the cost and the PDA refunds the excess, so the
//! PDA ends every instruction with the balance it started with (normally none) and opening stays permissionless.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, Token, TokenAccount};
use oracle::constants::MIN_ROUND_RETENTION_SECS;
use oracle::state::{feed_address, reward_vault_address, round_address, FailReason, Feed, Outcome, Phase, Round};
use pm_amm::types::Side;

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
/// How long an outage of a feed a market rides out before it resolves NO: it follows the feed's windows starting
/// within this long of its first one.
pub const OUTAGE_HORIZON_SECS: u32 = 3 * 3_600;
// Every followed window must still have its round when the market reads it: the oracle creates a missed window's
// round (as Failed) only within MIN_ROUND_RETENTION_SECS of the window start, and keeps settled rounds that long.
const _: () = assert!(OUTAGE_HORIZON_SECS < MIN_ROUND_RETENTION_SECS);

/// Windows a market follows on a feed with this cadence: as many as start within [`OUTAGE_HORIZON_SECS`] of the
/// first, so `ceil(OUTAGE_HORIZON_SECS / cadence_secs)`. `cadence_secs` is at least 1, so this is at most
/// `OUTAGE_HORIZON_SECS` and fits a u16.
pub fn max_attempts(cadence_secs: u32) -> u16 {
    const _: () = assert!(OUTAGE_HORIZON_SECS <= u16::MAX as u32);
    OUTAGE_HORIZON_SECS.div_ceil(cadence_secs) as u16
}

/// The cadence a round's feed runs at: the round's next window minus its own.
fn round_cadence(round: &Round) -> Result<u32> {
    u32::try_from(round.next_window_start - round.window_start)
        .ok()
        .filter(|&cadence| cadence > 0)
        .ok_or_else(|| error!(AdapterError::InvalidRoundCadence))
}

#[program]
pub mod pmamm {
    use super::*;

    /// Open the market "value > `threshold`" on an oracle round. Permissionless.
    ///
    /// The round must be accepting markets: still `Phase::Open` (pending, before its window starts). The feed must be
    /// eligible for the threshold at that window and the market opens at the feed's opening price
    /// (`oracle::odds::{check_eligible, opening_price_bps}`). pm-AMM's `end_ts` is the window start, so trading stops
    /// when counting starts; pm-AMM requires it to be more than 300 s away. `market_id` is pm-AMM's market PDA seed
    /// (caller-chosen, so a squatted id costs only a retry).
    pub fn open_market(ctx: Context<OpenMarket>, market_id: u64, threshold: u64) -> Result<()> {
        let (feed, round) = (&ctx.accounts.feed, &ctx.accounts.round);
        require!(round.phase(Clock::get()?.unix_timestamp)? == Phase::Open, AdapterError::RoundNotAcceptingMarkets);
        let window_start = round.window_start;
        oracle::odds::check_eligible(feed, window_start, threshold)?;
        let initial_price_bps = oracle::odds::opening_price_bps(feed, window_start, threshold);
        let name = name::market_name(feed.tag(), threshold, window_start)?;
        let max_attempts = max_attempts(round_cadence(round)?);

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

        let (pm_amm_market, feed, round) = (a.pm_amm_market.key(), a.feed.key(), a.round.key());
        ctx.accounts.market.set_inner(Market {
            pm_amm_market,
            feed,
            threshold,
            window_start,
            attempts: 1,
            max_attempts,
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
            max_attempts,
            initial_price_bps,
            rent_paid,
        });
        Ok(())
    }

    /// Settle the market from the round it follows, or move it to the feed's next window. Permissionless.
    ///
    /// - Final: YES iff the value is more than K; the pm-AMM market resolves with the PDA signing.
    /// - Failed, or no round and none can exist any more (see [`followed`]): a failed window. After `max_attempts`
    ///   failed windows the market resolves NO; before that it follows the feed's next window.
    /// - Pending, or no round yet while one can still be opened: nothing to do yet (an error).
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let market = &ctx.accounts.market;
        let window_start = market.window_start;
        match followed(ctx.accounts.round.as_ref(), &ctx.accounts.feed, window_start, now)? {
            Followed::Final { value } => {
                let outcome = if value > market.threshold { MarketStatus::Yes } else { MarketStatus::No };
                settle(ctx, outcome, Some(value))
            }
            Followed::Failed { .. } if market.attempts >= market.max_attempts => settle(ctx, MarketStatus::No, None),
            Followed::Failed { reason, next_window_start } => {
                let market = &mut ctx.accounts.market;
                market.window_start = next_window_start;
                market.attempts += 1;
                emit!(MarketRolled {
                    market: market.key(),
                    failed_window_start: window_start,
                    reason,
                    window_start: next_window_start,
                    attempts: market.attempts,
                });
                Ok(())
            }
        }
    }

    /// Move every creator fee held in one of the authority PDA's collateral token accounts to the oracle's reward
    /// vault, which funds verifier rewards. Permissionless: the destination is fixed.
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
    /// The oracle feed (owner checked by `Account`).
    #[account(address = feed_address(&feed.name) @ AdapterError::WrongFeed)]
    pub feed: Box<Account<'info, Feed>>,
    /// The feed's round the market opens on (owner checked by `Account`).
    #[account(address = round_address(&feed.key(), round.window_start) @ AdapterError::WrongRound)]
    pub round: Box<Account<'info, Round>>,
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

/// What the round a market follows says.
enum Followed {
    Final {
        value: u64,
    },
    /// The window failed; `reason` is `None` when it never had a round.
    Failed {
        reason: Option<FailReason>,
        next_window_start: i64,
    },
}

/// Reads the round for `window_start` (already checked to be at its oracle address). A round account that does not
/// exist is a window whose round was never opened: the oracle can still create it (as `Failed { NotOpened }` once the
/// window has started) until `MIN_ROUND_RETENTION_SECS` after the window start, so until then the market waits, and
/// after that the window has failed for good and the market moves on to the feed's next window.
///
/// The oracle closes a settled round only after `Round::retained_until`, at least `MIN_ROUND_RETENTION_SECS` after
/// the later of its settlement and its window start; a market must be resolved within that time, or its closed round
/// reads as never opened.
fn followed(round: &AccountInfo, feed: &Feed, window_start: i64, now: i64) -> Result<Followed> {
    if round.owner == &system_program::ID && round.data_is_empty() {
        require!(now - window_start >= MIN_ROUND_RETENTION_SECS as i64, AdapterError::RoundNotOpenedYet);
        return Ok(Followed::Failed { reason: None, next_window_start: feed.next_window_after(window_start) });
    }
    require_keys_eq!(*round.owner, oracle::ID, ErrorCode::AccountOwnedByWrongProgram);
    let round = Round::try_deserialize(&mut &round.try_borrow_data()?[..])?;
    match round.outcome()? {
        Outcome::Pending => err!(AdapterError::RoundPending),
        Outcome::Final { value, .. } => Ok(Followed::Final { value }),
        Outcome::Failed { reason } => {
            Ok(Followed::Failed { reason: Some(reason), next_window_start: round.next_window_start })
        }
    }
}

/// Resolves the pm-AMM market (the PDA signs) and records the outcome.
fn settle(ctx: Context<Resolve>, outcome: MarketStatus, value: Option<u64>) -> Result<()> {
    let side = match outcome {
        MarketStatus::Yes => Side::Yes,
        MarketStatus::No => Side::No,
        MarketStatus::Unresolved => unreachable!("settle is called with an outcome"),
    };
    pm_amm::cpi::resolve_market(
        CpiContext::new_with_signer(
            ctx.accounts.pm_amm_program.key(),
            pm_amm::cpi::accounts::ResolveMarket {
                signer: ctx.accounts.authority.to_account_info(),
                market: ctx.accounts.pm_amm_market.to_account_info(),
            },
            &[&[AUTHORITY_SEED, &[ctx.bumps.authority]]],
        ),
        side,
    )?;
    let market = &mut ctx.accounts.market;
    market.status = outcome;
    emit!(MarketResolved {
        market: market.key(),
        pm_amm_market: market.pm_amm_market,
        window_start: market.window_start,
        attempts: market.attempts,
        outcome,
        value,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    #[account(
        mut,
        has_one = pm_amm_market,
        has_one = feed,
        constraint = market.status == MarketStatus::Unresolved @ AdapterError::MarketResolved
    )]
    pub market: Account<'info, Market>,
    /// The market's feed (owner checked by `Account`): its cadence places the next window when a round never existed.
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the round the market follows, at its oracle address. It may not exist; `followed` reads it.
    #[account(address = round_address(&market.feed, market.window_start) @ AdapterError::WrongRound)]
    pub round: UncheckedAccount<'info>,
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: SystemAccount<'info>,
    /// CHECK: the market's pm-AMM market (has_one); pm-AMM checks the PDA is its authority.
    #[account(mut)]
    pub pm_amm_market: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, pm_amm::program::PmAmm>,
}

#[derive(Accounts)]
pub struct SweepFees<'info> {
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: SystemAccount<'info>,
    /// Where swaps paid the creator fee: any collateral token account the PDA owns (pm-AMM accepts any).
    #[account(mut, token::mint = COLLATERAL_MINT, token::authority = authority)]
    pub fee_account: Account<'info, TokenAccount>,
    /// The oracle's reward vault for the collateral mint (`["reward_vault", mint]` under the oracle).
    #[account(mut, address = reward_vault_address(&COLLATERAL_MINT) @ AdapterError::NotRewardVault)]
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
    /// The round it opened on, and its window start (the pm-AMM `end_ts`).
    pub round: Pubkey,
    pub window_start: i64,
    pub threshold: u64,
    pub max_attempts: u16,
    /// From the feed's hour-of-day histogram (`oracle::odds::opening_price_bps`).
    pub initial_price_bps: u16,
    /// Lamports pm-AMM's `initialize_market` took, paid by the opener through the authority PDA.
    pub rent_paid: u64,
}

/// A followed window failed and the market moved on to the next.
#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct MarketRolled {
    pub market: Pubkey,
    pub failed_window_start: i64,
    /// The round's failure; `None` when the window never had a round.
    pub reason: Option<FailReason>,
    /// The window followed now, and the windows followed so far counting it.
    pub window_start: i64,
    pub attempts: u16,
}

#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct MarketResolved {
    pub market: Pubkey,
    pub pm_amm_market: Pubkey,
    /// The window that decided it, and the windows followed counting it.
    pub window_start: i64,
    pub attempts: u16,
    pub outcome: MarketStatus,
    /// The final value, when a round finalized; `None` after `max_attempts` failed windows.
    pub value: Option<u64>,
}

#[event]
#[derive(Debug, PartialEq, Eq)]
pub struct FeesSwept {
    pub fee_account: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
}

/// Numbered from 7000, clear of the oracle's codes (from 6000), which open_market passes through from
/// `oracle::odds::check_eligible`.
#[error_code(offset = 7000)]
pub enum AdapterError {
    #[msg("the fee account holds no creator fees")]
    NothingToSweep,
    #[msg("the threshold is above name::MAX_THRESHOLD")]
    ThresholdTooLarge,
    #[msg("the round is not accepting markets: it is no longer pending before its window")]
    RoundNotAcceptingMarkets,
    #[msg("the feed is not at its oracle address")]
    WrongFeed,
    #[msg("the round is not the market's round on this feed")]
    WrongRound,
    #[msg("the round's next window is not after its own")]
    InvalidRoundCadence,
    #[msg("fees go to the oracle's reward vault for the collateral mint")]
    NotRewardVault,
    #[msg("the market is already resolved")]
    MarketResolved,
    #[msg("the followed round has not settled yet")]
    RoundPending,
    #[msg("the followed window has no round yet; open it with the oracle's open_round")]
    RoundNotOpenedYet,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_attempts_covers_the_outage_horizon_in_whole_windows() {
        let cases = [(600, 18), (4_000, 3), (7, 1_543), (1, 10_800), (10_800, 1), (86_400, 1)];
        for (cadence, attempts) in cases {
            assert_eq!(max_attempts(cadence), attempts, "cadence {cadence}");
        }
    }
}
