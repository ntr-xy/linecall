//! Config: created once by the program's upgrade authority, tunable by the config authority.

use anchor_lang::prelude::*;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::constants::*;
use crate::error::OracleError;
use crate::events::ConfigUpdated;
use crate::program::Oracle;
use crate::state::{Config, ConfigParams, RewardPool};

impl ConfigParams {
    pub fn validate(&self) -> Result<()> {
        require!(self.quorum >= 1 && self.quorum as u16 <= MAX_COMMITS, OracleError::InvalidQuorum);
        require!(self.tolerance.bps as u64 <= BPS, OracleError::InvalidTolerance);
        let p = &self.phases;
        require!(p.observe_secs > 0 && p.commit_secs > 0 && p.reveal_secs > 0, OracleError::InvalidPhaseDurations);
        require!(self.min_stake > 0, OracleError::InvalidMinStake);
        Ok(())
    }
}

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()))]
    pub program: Program<'info, Oracle>,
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
    });
    ctx.accounts.pool.set_inner(RewardPool { total_shares: 0, shares_issued: 0, claimed: 0, bump: ctx.bumps.pool });
    emit!(ConfigUpdated { params });
    Ok(())
}

#[derive(Accounts)]
pub struct UpdateConfig<'info> {
    pub authority: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = authority @ OracleError::NotConfigAuthority)]
    pub config: Account<'info, Config>,
}

pub fn handle_update_config(ctx: Context<UpdateConfig>, params: ConfigParams) -> Result<()> {
    params.validate()?;
    ctx.accounts.config.params = params;
    emit!(ConfigUpdated { params });
    Ok(())
}
