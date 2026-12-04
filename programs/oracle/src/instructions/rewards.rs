//! The reward pool: anyone deposits; a verifier claims the rewards its agreeing reveals were allocated (see
//! `crate::pool`).

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use super::vault;
use crate::constants::*;
use crate::error::OracleError;
use crate::events::{RewardsClaimed, RewardsDeposited};
use crate::state::{Config, RewardPool, Verifier};

#[event_cpi]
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
    emit_cpi!(RewardsDeposited { depositor: ctx.accounts.depositor.key(), amount });
    Ok(())
}

#[event_cpi]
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
    /// Never the reward vault itself: Anchor refuses the same mutable account twice.
    #[account(mut, token::mint = config.mint)]
    pub destination: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Pays the verifier its pending rewards.
pub fn handle_claim_rewards(ctx: Context<ClaimRewards>) -> Result<()> {
    require!(ctx.accounts.verifier.pending_rewards > 0, OracleError::NothingToClaim);
    let amount = ctx.accounts.pool.pay(&mut ctx.accounts.verifier)?;
    vault::pay_out(
        &ctx.accounts.token_program,
        &ctx.accounts.reward_vault,
        &ctx.accounts.destination,
        &ctx.accounts.config,
        amount,
    )?;
    emit_cpi!(RewardsClaimed { verifier: ctx.accounts.verifier.key(), amount });
    Ok(())
}
