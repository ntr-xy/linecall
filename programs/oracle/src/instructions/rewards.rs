//! The reward pool: anyone deposits; a verifier claims what its shares have earned (see `crate::pool`).

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use super::vault;
use crate::constants::*;
use crate::error::OracleError;
use crate::events::{RewardsClaimed, RewardsDeposited};
use crate::state::{Config, RewardPool, Verifier};

#[derive(Accounts)]
pub struct DepositRewards<'info> {
    pub depositor: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, token::mint = config.mint, token::authority = depositor)]
    pub depositor_token: Account<'info, TokenAccount>,
    #[account(mut, seeds = [REWARD_VAULT_SEED, config.mint.as_ref()], bump = config.reward_vault_bump)]
    pub reward_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// A plain token transfer to the reward vault funds the pool just as well; this records who deposited.
pub fn handle_deposit_rewards(ctx: Context<DepositRewards>, amount: u64) -> Result<()> {
    require!(amount > 0, OracleError::ZeroAmount);
    vault::deposit(
        &ctx.accounts.token_program,
        &ctx.accounts.depositor_token,
        &ctx.accounts.reward_vault,
        &ctx.accounts.depositor,
        amount,
    )?;
    emit!(RewardsDeposited { depositor: ctx.accounts.depositor.key(), amount });
    Ok(())
}

#[derive(Accounts)]
pub struct ClaimRewards<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [POOL_SEED], bump = pool.bump)]
    pub pool: Account<'info, RewardPool>,
    #[account(mut, has_one = authority @ OracleError::NotVerifierAuthority)]
    pub verifier: Account<'info, Verifier>,
    #[account(mut, seeds = [REWARD_VAULT_SEED, config.mint.as_ref()], bump = config.reward_vault_bump)]
    pub reward_vault: Account<'info, TokenAccount>,
    #[account(mut, token::mint = config.mint)]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Pays the verifier everything its shares have earned so far (see `crate::pool`).
pub fn handle_claim_rewards(ctx: Context<ClaimRewards>) -> Result<()> {
    require!(ctx.accounts.verifier.shares > 0, OracleError::NoShares);
    let amount = ctx.accounts.pool.claim(ctx.accounts.reward_vault.amount, &mut ctx.accounts.verifier)?;
    require!(amount > 0, OracleError::NothingToClaim);
    vault::pay_out(
        &ctx.accounts.token_program,
        &ctx.accounts.reward_vault,
        &ctx.accounts.destination,
        &ctx.accounts.config,
        amount,
    )?;
    emit!(RewardsClaimed { verifier: ctx.accounts.verifier.key(), amount });
    Ok(())
}
