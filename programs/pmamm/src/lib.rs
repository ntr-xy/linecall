//! Parallax pm-AMM adapter (architecture §5.2). Opens pm-AMM markets on oracle rounds with a program PDA as the
//! market authority, resolves them from the oracle's Round accounts (read directly, never CPI'd; a failed window rolls
//! the market to the feed's next operating one), and moves the creator fees that third-party trades pay into that PDA
//! on to the oracle's reward vault.
//!
//! The authority PDA is system-owned and data-less: pm-AMM's `initialize_market` makes its `authority` signer also the
//! payer of every account it creates, so the PDA must pay while it signs by `invoke_signed`. It holds no standing
//! float: within `open_market` the opener fronts it an upper bound of the cost and the PDA refunds the excess, so the
//! PDA ends every instruction with the balance it started with (normally none) and opening stays permissionless.
//!
//! Events are emitted with `emit_cpi!` only, as self-CPI data read from inner instructions (see `oracle::events`).

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, Token, TokenAccount};
use oracle::constants::{MIN_ROUND_RETENTION_SECS, SECONDS_PER_HOUR};
use oracle::state::{
    feed_address_with_bump, missing_round, reward_vault_address, round_address, round_address_with_bump, FailReason,
    Feed, MissingRound, Outcome, Phase, Round,
};
use pm_amm::types::Side;

pub mod cost;
pub mod name;
pub mod state;

pub use state::{Market, MarketStatus};

declare_id!("83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2");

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
/// The compute-unit limit a client requests for a transaction that opens a market: its compute-budget instructions and
/// one `open_market`. More than the 200 000 CU a transaction gets by default, which some markets need.
///
/// The most measured over a declared sweep times [`OPEN_MARKET_COMPUTE_HEADROOM_PERCENT`], rounded up to a multiple of
/// 1 000 CU. The sweep (`tests/pmamm/tests/hours.rs`) takes the costliest choice of everything a caller controls
/// (history values over the whole value range in every hour, the longest feed name and tag, several thresholds up to
/// `name::MAX_THRESHOLD` and several windows; the feed and round are checked with their stored bumps, so neither
/// name nor window varies the cost), then opens markets with ids 0..1024, each transaction requesting this limit: at
/// most 219 685 CU, × 1.25 = 274 607 → 275 000.
///
/// What varies is the market id, which seeds pm-AMM's market PDA and so the addresses found from it by on-chain
/// search (pm-AMM's, Metaplex's and the adapter's). Each failed bump costs 1 500 CU and happens with probability 1/2,
/// so an id's failures are negative-binomial with p = 1/2 and one success per search: the sweep fits 9 searches
/// (mean 9.0 failures, variance 18.0; least 176 185 CU, with none). This limit allows 65 failures: a random id (a keeper derives its ids by hash) needs
/// more with probability about 1e-12. The sweep fails once the most it measures is above this limit / 1.25: derive
/// the value again then.
pub const OPEN_MARKET_COMPUTE_UNITS: u32 = 275_000;
/// Headroom of [`OPEN_MARKET_COMPUTE_UNITS`] over the most compute measured for `open_market`, in percent.
pub const OPEN_MARKET_COMPUTE_HEADROOM_PERCENT: u32 = 125;

/// How long an outage of a feed a market rides out before it resolves NO, in the feed's operating time: it follows
/// as many windows as start within this long on its cadence ([`max_attempts`]), skipping windows outside the feed's
/// operating hours.
pub const OUTAGE_HORIZON_SECS: u32 = 3 * 3_600;
// A market reads each window it follows before the oracle may close that window's round (MIN_ROUND_RETENTION_SECS
// after the window start at the earliest), given a keeper that resolves within hours rather than half a day.
const _: () = assert!(OUTAGE_HORIZON_SECS < MIN_ROUND_RETENTION_SECS);

/// Bounds on `max_attempts`, which a market takes from its feed's cadence ([`max_attempts`]): it opens only on feeds
/// with a cadence of about 5 to 30 minutes.
///
/// What the NO-by-outage rule leaves of the opening price: a market resolves NO without a value only after
/// `max_attempts` (at least [`MIN_ATTEMPTS`]) consecutive failed windows. It opens only on rewarded feeds, and only if
/// the feed has recorded at least `oracle::odds::MIN_FAILURE_SAMPLES` rounds in its current stats epoch (reset by a
/// spec or hours change), finalized or failed (never-opened windows of an active feed count as failed), of which at
/// most `oracle::odds::MAX_FAILURE_RATE_BPS` (10%) failed (`FeedPricing::check_eligible`). That is guaranteed; what
/// follows is not: if the feed keeps failing at that rate and failures are independent, [`MIN_ATTEMPTS`] of them in a
/// row has odds of about 1e-6, so a NO without a value means an outage, which is disclosed, and `opening_price_bps`
/// (from finalized values alone) prices "value > K".
/// [`MAX_ATTEMPTS`] bounds how many windows one market can be rolled through (and so the work and the time to reach
/// its answer) on a very fast feed.
pub const MIN_ATTEMPTS: u16 = 6;
pub const MAX_ATTEMPTS: u16 = 36;
// A market opens only on cadences giving at least MIN_ATTEMPTS windows, i.e. shorter than
// OUTAGE_HORIZON_SECS / (MIN_ATTEMPTS − 1) (2160 s): at most an hour, so every UTC hour holds a window start and the
// feed's next operating window always exists within the oracle's search horizon
// (`oracle::schedule::operating_window_at_or_after`). A market can never be stranded for want of a next window.
const _: () = assert!(OUTAGE_HORIZON_SECS <= (MIN_ATTEMPTS as u32 - 1) * SECONDS_PER_HOUR as u32);

/// Windows a market follows on a feed with this cadence: as many as start within [`OUTAGE_HORIZON_SECS`] of the
/// first, so `ceil(OUTAGE_HORIZON_SECS / cadence_secs)`. `cadence_secs` is at least 1, so this is at most
/// `OUTAGE_HORIZON_SECS` and fits a u16. Only operating windows are followed, so with operating hours the windows
/// can span more wall time; their number is the same.
pub fn max_attempts(cadence_secs: u32) -> u16 {
    const _: () = assert!(OUTAGE_HORIZON_SECS <= u16::MAX as u32);
    OUTAGE_HORIZON_SECS.div_ceil(cadence_secs) as u16
}

#[program]
pub mod pmamm {
    use super::*;

    /// Open the market "value > `threshold`" on an oracle round. Permissionless.
    ///
    /// The round must be accepting markets: still `Phase::Open` (pending, before its window starts), and opened in
    /// the feed's current stats epoch (`Feed::stats_epoch`; a new spec or new hours starts one), whose history prices
    /// it. The feed must be rewarded (vetted by the oracle's config authority), have a cadence giving
    /// `MIN_ATTEMPTS..=MAX_ATTEMPTS` windows, and be eligible for the threshold at that window; the market opens at
    /// the feed's opening price (`oracle::odds::FeedPricing::{check_eligible, opening_price_bps}`, from one pricing
    /// of the feed). The market records the round's spec hash: only rounds of that spec decide it. pm-AMM's `end_ts`
    /// is the window start, so trading stops when counting starts; pm-AMM requires it to be more than 300 s away.
    /// `market_id` is pm-AMM's market PDA seed (caller-chosen, so a squatted id costs only a retry).
    pub fn open_market(ctx: Context<OpenMarket>, market_id: u64, threshold: u64) -> Result<()> {
        let (feed, round) = (&ctx.accounts.feed, &ctx.accounts.round);
        require!(round.phase(Clock::get()?.unix_timestamp)? == Phase::Open, AdapterError::RoundNotAcceptingMarkets);
        let window_start = round.window_start;
        require!(round.stats_epoch == feed.stats_epoch, AdapterError::RoundEpochNotCurrent);
        // The feed's pooled dispersion ratio, computed once for both.
        let pricing = oracle::odds::FeedPricing::of(feed);
        pricing.check_eligible(window_start, threshold)?;
        let initial_price_bps = pricing.opening_price_bps(window_start, threshold);
        let name = name::market_name(feed.tag(), threshold, window_start)?;
        let max_attempts = max_attempts(feed.cadence_secs);
        require!((MIN_ATTEMPTS..=MAX_ATTEMPTS).contains(&max_attempts), AdapterError::CadenceOutOfRange);
        require!(feed.rewarded, AdapterError::FeedNotRewarded);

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

        // pm-AMM only debits its payer: the PDA ends between its baseline and baseline + fronted.
        let left = a.authority.lamports();
        let refund = left.checked_sub(baseline).ok_or(AdapterError::OpenCostAboveBound)?;
        let rent_paid = fronted.checked_sub(refund).ok_or(AdapterError::AuthorityCredited)?;
        system_program::transfer(
            CpiContext::new_with_signer(
                a.system_program.key(),
                system_program::Transfer { from: a.authority.to_account_info(), to: a.payer.to_account_info() },
                authority_seeds,
            ),
            refund,
        )?;

        let (pm_amm_market, feed, round, spec_hash) =
            (a.pm_amm_market.key(), a.feed.key(), a.round.key(), a.round.spec_hash);
        ctx.accounts.market.set_inner(Market {
            pm_amm_market,
            feed,
            spec_hash,
            threshold,
            window_start,
            attempts: 1,
            max_attempts,
            status: MarketStatus::Unresolved,
            bump: ctx.bumps.market,
        });
        emit_cpi!(MarketOpened {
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
    /// - A failed window (see [`WindowFailure`]): after `max_attempts` of them the market resolves NO; before that it
    ///   follows the feed's next operating window.
    /// - Pending, or no round yet while one can still be opened: nothing to do yet (an error).
    /// - No round and too late to know why (`RoundExpired`): never resolved by this instruction.
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let market = &ctx.accounts.market;
        let window_start = market.window_start;
        let round = followed_round(ctx.accounts.round.as_ref(), market)?;
        match followed(round, &ctx.accounts.feed, market, now)? {
            Followed::Final { value } => {
                let outcome = if value > market.threshold { MarketStatus::Yes } else { MarketStatus::No };
                settle(ctx, outcome, Some(value))
            }
            Followed::Failed { .. } if market.attempts >= market.max_attempts => settle(ctx, MarketStatus::No, None),
            Followed::Failed { failure, next_window_start } => {
                let market = &mut ctx.accounts.market;
                market.window_start = next_window_start;
                market.attempts += 1;
                emit_cpi!(MarketRolled {
                    market: market.key(),
                    failed_window_start: window_start,
                    failure,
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
        emit_cpi!(FeesSwept {
            fee_account: ctx.accounts.fee_account.key(),
            destination: ctx.accounts.destination.key(),
            amount,
        });
        Ok(())
    }
}

#[event_cpi]
#[derive(Accounts)]
pub struct OpenMarket<'info> {
    /// Pays the adapter Market's rent and, through the authority PDA, everything pm-AMM's `initialize_market` takes.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [AUTHORITY_SEED], bump)]
    pub authority: SystemAccount<'info>,
    /// The oracle feed (owner checked by `Account`), at its address by its stored bump.
    #[account(
        constraint = feed_address_with_bump(&feed.name, feed.bump) == Some(feed.key()) @ AdapterError::WrongFeed
    )]
    pub feed: Box<Account<'info, Feed>>,
    /// The feed's round the market opens on (owner checked by `Account`), at its address by its stored bump.
    #[account(
        constraint = round_address_with_bump(&feed.key(), round.window_start, round.bump) == Some(round.key())
            @ AdapterError::WrongRound
    )]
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

/// Why a followed window counts as failed.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowFailure {
    /// The oracle's round failed.
    Round { reason: FailReason },
    /// The window never had a round (`oracle::state::MissingRound::NeverOpened`).
    NeverOpened,
    /// The round measured under another spec than the market opened on: it does not answer the market's question.
    SpecChanged,
    /// The window has started with no round, outside the feed's operating hours, which changed after the market came
    /// to follow it (`oracle::state::MissingRound::OutsideHours`): the oracle will not open it under them.
    OutsideHours,
}

/// What the window a market follows says.
enum Followed {
    Final { value: u64 },
    Failed { failure: WindowFailure, next_window_start: i64 },
}

/// The round the market follows, `None` if it does not exist, after checking `account` is at its oracle address. An
/// existing round is checked by its stored bump, at a fixed cost. A missing one has no bump to take, so its address is
/// searched for (`round_address`): a non-canonical bump would give an empty address that could pass for the
/// missing round.
fn followed_round(account: &AccountInfo, market: &Market) -> Result<Option<Round>> {
    if account.owner == &oracle::ID {
        let round = Round::try_deserialize(&mut &account.try_borrow_data()?[..])?;
        let address = round_address_with_bump(&market.feed, market.window_start, round.bump);
        require!(address == Some(account.key()), AdapterError::WrongRound);
        return Ok(Some(round));
    }
    require_keys_eq!(round_address(&market.feed, market.window_start), account.key(), AdapterError::WrongRound);
    require!(account.owner == &system_program::ID && account.data_is_empty(), ErrorCode::AccountOwnedByWrongProgram);
    Ok(None)
}

/// Reads the round for the market's window (`followed_round`).
///
/// A missing round account means, by the oracle's horizons and the feed's operating hours
/// (`oracle::state::missing_round`): while an operating window is still creatable, not opened yet
/// (`RoundNotOpenedYet`: the keeper opens it, as `Failed { NotOpened }` once the window has started); then, until the
/// retention horizon, never opened (a failed window); a window outside the hours, from its start until the retention
/// horizon, has no round under them (a failed window: the custodian removed its hour after the market came to follow
/// it); after the retention horizon, unknown, since the round may have been opened and closed (`RoundExpired`: the
/// market is never resolved from an absence it cannot read). A failed window without a round is followed by the
/// feed's next operating window under its current hours. A round of another spec than the market's is a failed window whatever its outcome;
/// a failed round is followed by the next operating window it snapshotted at open.
///
/// A window outside the hours counts as an attempt, like any failed window, so the hours cannot keep a market open
/// beyond `max_attempts` resolves: removing hours can push a market toward NO, as a spec change or retirement can,
/// and is the custodian's alone (`set_feed_hours`). It counts only once it has started (before, `RoundNotOpenedYet`:
/// the hours may change back), so taking hours out cannot run a market through its attempts faster than its windows
/// occur.
fn followed(round: Option<Round>, feed: &Feed, market: &Market, now: i64) -> Result<Followed> {
    let window_start = market.window_start;
    let Some(round) = round else {
        let failure = match missing_round(feed.hours, window_start, now) {
            MissingRound::NeverOpened => WindowFailure::NeverOpened,
            MissingRound::OutsideHours => WindowFailure::OutsideHours,
            MissingRound::NotOpenedYet => return err!(AdapterError::RoundNotOpenedYet),
            MissingRound::Unknown => return err!(AdapterError::RoundExpired),
        };
        let next_window_start = feed.next_operating_window_after(window_start)?;
        return Ok(Followed::Failed { failure, next_window_start });
    };
    let next_window_start = round.next_window_start;
    if round.spec_hash != market.spec_hash {
        return Ok(Followed::Failed { failure: WindowFailure::SpecChanged, next_window_start });
    }
    match round.outcome()? {
        Outcome::Pending => err!(AdapterError::RoundPending),
        Outcome::Final { value, .. } => Ok(Followed::Final { value }),
        Outcome::Failed { reason } => {
            Ok(Followed::Failed { failure: WindowFailure::Round { reason }, next_window_start })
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
    emit_cpi!(MarketResolved {
        market: market.key(),
        pm_amm_market: market.pm_amm_market,
        window_start: market.window_start,
        attempts: market.attempts,
        outcome,
        value,
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct Resolve<'info> {
    #[account(
        mut,
        has_one = pm_amm_market,
        has_one = feed,
        constraint = market.status == MarketStatus::Unresolved @ AdapterError::MarketResolved
    )]
    pub market: Account<'info, Market>,
    /// The market's feed (owner checked by `Account`): its cadence and operating hours place the next window when a
    /// round never existed.
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: the round the market follows. It may not exist; `followed_round` checks its address and reads it.
    pub round: UncheckedAccount<'info>,
    #[account(seeds = [AUTHORITY_SEED], bump)]
    pub authority: SystemAccount<'info>,
    /// CHECK: the market's pm-AMM market (has_one); pm-AMM checks the PDA is its authority.
    #[account(mut)]
    pub pm_amm_market: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, pm_amm::program::PmAmm>,
}

#[event_cpi]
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
    /// From the feed's hour-of-day histogram (`oracle::odds::FeedPricing::opening_price_bps`).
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
    pub failure: WindowFailure,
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
/// `oracle::odds::FeedPricing::check_eligible`.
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
    #[msg("fees go to the oracle's reward vault for the collateral mint")]
    NotRewardVault,
    #[msg("the market is already resolved")]
    MarketResolved,
    #[msg("the followed round has not settled yet")]
    RoundPending,
    #[msg("the followed window has no round yet; open it with the oracle's open_round")]
    RoundNotOpenedYet,
    #[msg(
        "the followed window has no round and is past the oracle's retention horizon: its round may have been closed"
    )]
    RoundExpired,
    #[msg("the feed's cadence gives a number of windows outside MIN_ATTEMPTS..=MAX_ATTEMPTS")]
    CadenceOutOfRange,
    #[msg("markets open only on feeds the oracle rewards")]
    FeedNotRewarded,
    #[msg("pm-AMM's initialize_market took more than open_cost_bound")]
    OpenCostAboveBound,
    #[msg("the authority PDA gained lamports during initialize_market")]
    AuthorityCredited,
    #[msg(
        "the round was opened in an earlier stats epoch than the feed's (before a spec or hours change): its history \
         does not price it"
    )]
    RoundEpochNotCurrent,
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
