//! Config: created once by the program's upgrade authority. The config authority tunes parameters, admits
//! verifiers, sets feed consensus terms, withdraws slashed stake from the treasury and hands over its role in two
//! steps.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use super::vault;
use crate::constants::*;
use crate::error::OracleError;
use crate::events::{
    AuthorityChanged, AuthorityProposed, ConfigUpdated, FeedRewardedSet, FeedTermsUpdated, TreasuryWithdrawn,
    VerifierStatusChanged,
};
use crate::program::Oracle;
use crate::state::{Config, ConfigParams, Feed, RewardPool, Tolerance, Verifier, VerifierStatus};

fn validate_terms(quorum: u8, tolerance: &Tolerance) -> Result<()> {
    require!(quorum >= 1 && quorum as u16 <= MAX_COMMITS, OracleError::InvalidQuorum);
    require!(tolerance.bps as u64 <= BPS, OracleError::InvalidTolerance);
    Ok(())
}

impl ConfigParams {
    pub fn validate(&self) -> Result<()> {
        validate_terms(self.quorum, &self.tolerance)?;
        let p = &self.phases;
        require!(p.observe_secs > 0 && p.commit_secs > 0 && p.reveal_secs > 0, OracleError::InvalidPhaseDurations);
        require!(self.min_stake > 0, OracleError::InvalidMinStake);
        require!(self.slash_amount <= self.min_stake, OracleError::InvalidSlashAmount);
        require!(self.round_retention_secs >= MIN_ROUND_RETENTION_SECS, OracleError::InvalidRetention);
        require!(self.max_open_lead_secs > 0, OracleError::InvalidOpenLead);
        require!((1..=BPS).contains(&(self.allocation_bps as u64)), OracleError::InvalidAllocation);
        Ok(())
    }
}

#[event_cpi]
#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    /// This program, whose program data names its upgrade authority. Not `program`: `#[event_cpi]` appends that name.
    #[account(constraint = oracle_program.programdata_address()? == Some(program_data.key()))]
    pub oracle_program: Program<'info, Oracle>,
    #[account(constraint = program_data.upgrade_authority_address == Some(authority.key()) @ OracleError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,
    #[account(init, payer = authority, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    #[account(init, payer = authority, space = 8 + RewardPool::INIT_SPACE, seeds = [POOL_SEED], bump)]
    pub pool: Account<'info, RewardPool>,
    pub mint: Account<'info, Mint>,
    #[account(init, payer = authority, seeds = [STAKE_VAULT_SEED, mint.key().as_ref()], bump, token::mint = mint, token::authority = config)]
    pub stake_vault: Account<'info, TokenAccount>,
    #[account(init, payer = authority, seeds = [REWARD_VAULT_SEED, mint.key().as_ref()], bump, token::mint = mint, token::authority = config)]
    pub reward_vault: Account<'info, TokenAccount>,
    #[account(init, payer = authority, seeds = [TREASURY_SEED, mint.key().as_ref()], bump, token::mint = mint, token::authority = config)]
    pub treasury: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_init_config(ctx: Context<InitConfig>, params: ConfigParams) -> Result<()> {
    params.validate()?;
    ctx.accounts.config.set_inner(Config {
        authority: ctx.accounts.authority.key(),
        mint: ctx.accounts.mint.key(),
        params,
        bump: ctx.bumps.config,
        stake_vault_bump: ctx.bumps.stake_vault,
        reward_vault_bump: ctx.bumps.reward_vault,
        treasury_bump: ctx.bumps.treasury,
        pending_authority: None,
    });
    ctx.accounts.pool.set_inner(RewardPool { allocated: 0, claimed: 0, bump: ctx.bumps.pool });
    emit_cpi!(ConfigUpdated { params });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct ConfigAuthority<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = authority @ OracleError::NotConfigAuthority)]
    pub config: Account<'info, Config>,
}

pub fn handle_update_config(ctx: Context<ConfigAuthority>, params: ConfigParams) -> Result<()> {
    params.validate()?;
    ctx.accounts.config.params = params;
    emit_cpi!(ConfigUpdated { params });
    Ok(())
}

/// Step one of handing over the config: the authority names its successor (or `None` to cancel).
pub fn handle_propose_authority(ctx: Context<ConfigAuthority>, new_authority: Option<Pubkey>) -> Result<()> {
    ctx.accounts.config.pending_authority = new_authority;
    emit_cpi!(AuthorityProposed { authority: ctx.accounts.config.authority, proposed: new_authority });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct AcceptAuthority<'info> {
    pub new_authority: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
}

/// Step two: the proposed authority accepts.
pub fn handle_accept_authority(ctx: Context<AcceptAuthority>) -> Result<()> {
    let config = &mut ctx.accounts.config;
    require!(config.pending_authority == Some(ctx.accounts.new_authority.key()), OracleError::NotPendingAuthority);
    let previous = config.authority;
    config.authority = ctx.accounts.new_authority.key();
    config.pending_authority = None;
    emit_cpi!(AuthorityChanged { previous, authority: config.authority });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct WithdrawTreasury<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = authority @ OracleError::NotConfigAuthority)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [TREASURY_SEED, config.mint.as_ref()], bump = config.treasury_bump)]
    pub treasury: Account<'info, TokenAccount>,
    /// Never the treasury itself: Anchor refuses the same mutable account twice.
    #[account(mut, token::mint = config.mint)]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Moves slashed stake out of the treasury.
pub fn handle_withdraw_treasury(ctx: Context<WithdrawTreasury>, amount: u64) -> Result<()> {
    require!(amount > 0, OracleError::ZeroAmount);
    vault::pay_out(
        &ctx.accounts.token_program,
        &ctx.accounts.treasury,
        &ctx.accounts.destination,
        &ctx.accounts.config,
        amount,
    )?;
    emit_cpi!(TreasuryWithdrawn { destination: ctx.accounts.destination.key(), amount });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetVerifierStatus<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = authority @ OracleError::NotConfigAuthority)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub verifier: Account<'info, Verifier>,
}

fn set_verifier_status(ctx: Context<SetVerifierStatus>, status: VerifierStatus) -> Result<()> {
    let verifier = &mut ctx.accounts.verifier;
    verifier.status = status;
    emit_cpi!(VerifierStatusChanged { verifier: verifier.key(), status });
    Ok(())
}

/// Admits a verifier to commit.
pub fn handle_approve_verifier(ctx: Context<SetVerifierStatus>) -> Result<()> {
    set_verifier_status(ctx, VerifierStatus::Approved)
}

/// Stops a verifier from committing. Commits it already made still reveal and settle.
pub fn handle_revoke_verifier(ctx: Context<SetVerifierStatus>) -> Result<()> {
    set_verifier_status(ctx, VerifierStatus::Revoked)
}

#[event_cpi]
#[derive(Accounts)]
pub struct FeedByConfigAuthority<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = authority @ OracleError::NotConfigAuthority)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub feed: Account<'info, Feed>,
}

/// Sets a feed's quorum and tolerance for rounds opened from now on.
pub fn handle_update_feed_terms(ctx: Context<FeedByConfigAuthority>, quorum: u8, tolerance: Tolerance) -> Result<()> {
    validate_terms(quorum, &tolerance)?;
    let feed = &mut ctx.accounts.feed;
    feed.quorum = quorum;
    feed.tolerance = tolerance;
    emit_cpi!(FeedTermsUpdated { feed: feed.key(), quorum, tolerance });
    Ok(())
}

/// Whether the feed's Final rounds are allocated rewards (from the next finalize on).
pub fn handle_set_feed_rewarded(ctx: Context<FeedByConfigAuthority>, rewarded: bool) -> Result<()> {
    let feed = &mut ctx.accounts.feed;
    feed.rewarded = rewarded;
    emit_cpi!(FeedRewardedSet { feed: feed.key(), rewarded });
    Ok(())
}
