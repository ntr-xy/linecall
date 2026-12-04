//! Verifiers: a staked identity owned by an authority key; a separate operator key signs commits and reveals.
//! Anyone may register with stake; the config authority approves verifiers before they can commit.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use super::vault;
use crate::constants::*;
use crate::error::OracleError;
use crate::events::VerifierStakeChanged;
use crate::state::{Config, Verifier, VerifierStatus};

/// What every verifier instruction emits: the verifier's identity, keys and stake as they now are.
fn stake_changed(verifier: &Account<Verifier>) -> VerifierStakeChanged {
    VerifierStakeChanged {
        verifier: verifier.key(),
        authority: verifier.authority,
        operator: verifier.operator,
        stake: verifier.stake,
    }
}

#[event_cpi]
#[derive(Accounts)]
pub struct RegisterVerifier<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(init, payer = authority, space = 8 + Verifier::INIT_SPACE, seeds = [VERIFIER_SEED, authority.key().as_ref()], bump)]
    pub verifier: Account<'info, Verifier>,
    #[account(mut, token::mint = config.mint, token::authority = authority)]
    pub authority_token: Account<'info, TokenAccount>,
    #[account(mut, seeds = [STAKE_VAULT_SEED, config.mint.as_ref()], bump = config.stake_vault_bump)]
    pub stake_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn handle_register_verifier(ctx: Context<RegisterVerifier>, operator: Pubkey, stake: u64) -> Result<()> {
    require!(stake >= ctx.accounts.config.params.min_stake, OracleError::StakeBelowMinimum);
    vault::deposit(
        &ctx.accounts.token_program,
        &ctx.accounts.authority_token,
        &ctx.accounts.stake_vault,
        &ctx.accounts.authority,
        stake,
    )?;
    ctx.accounts.verifier.set_inner(Verifier {
        authority: ctx.accounts.authority.key(),
        operator,
        status: VerifierStatus::Pending,
        stake,
        exposure: 0,
        open_commits: 0,
        rounds_served: 0,
        agreements: 0,
        slashes: 0,
        slashed: 0,
        pending_rewards: 0,
        claimed: 0,
        bump: ctx.bumps.verifier,
    });
    emit_cpi!(stake_changed(&ctx.accounts.verifier));
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct ChangeStake<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, has_one = authority @ OracleError::NotVerifierAuthority)]
    pub verifier: Account<'info, Verifier>,
    #[account(mut, token::mint = config.mint)]
    pub authority_token: Account<'info, TokenAccount>,
    #[account(mut, seeds = [STAKE_VAULT_SEED, config.mint.as_ref()], bump = config.stake_vault_bump)]
    pub stake_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn handle_add_stake(ctx: Context<ChangeStake>, amount: u64) -> Result<()> {
    require!(amount > 0, OracleError::ZeroAmount);
    vault::deposit(
        &ctx.accounts.token_program,
        &ctx.accounts.authority_token,
        &ctx.accounts.stake_vault,
        &ctx.accounts.authority,
        amount,
    )?;
    let verifier = &mut ctx.accounts.verifier;
    verifier.stake = verifier.stake.checked_add(amount).ok_or(OracleError::Overflow)?;
    emit_cpi!(stake_changed(verifier));
    Ok(())
}

/// Down to `Verifier::withdraw_floor`: `min_stake + exposure` while commits are open (so pending penalties stay
/// covered), everything once none are.
pub fn handle_withdraw_stake(ctx: Context<ChangeStake>, amount: u64) -> Result<()> {
    require!(amount > 0, OracleError::ZeroAmount);
    let min_stake = ctx.accounts.config.params.min_stake;
    let verifier = &mut ctx.accounts.verifier;
    let remaining = verifier.stake.checked_sub(amount).ok_or(OracleError::InsufficientStake)?;
    require!(remaining as u128 >= verifier.withdraw_floor(min_stake), OracleError::InsufficientStake);
    verifier.stake = remaining;
    vault::pay_out(
        &ctx.accounts.token_program,
        &ctx.accounts.stake_vault,
        &ctx.accounts.authority_token,
        &ctx.accounts.config,
        amount,
    )?;
    emit_cpi!(stake_changed(&ctx.accounts.verifier));
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetOperator<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority @ OracleError::NotVerifierAuthority)]
    pub verifier: Account<'info, Verifier>,
}

pub fn handle_set_operator(ctx: Context<SetOperator>, operator: Pubkey) -> Result<()> {
    ctx.accounts.verifier.operator = operator;
    emit_cpi!(stake_changed(&ctx.accounts.verifier));
    Ok(())
}
