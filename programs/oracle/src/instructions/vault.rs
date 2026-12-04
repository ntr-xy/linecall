//! Token movements into and out of the program's vaults. The config PDA owns both vaults.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

use crate::constants::CONFIG_SEED;
use crate::state::Config;

/// Moves `amount` from a user's token account, signed by its owner.
pub fn deposit<'info>(
    token_program: &Program<'info, Token>,
    from: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    owner: &Signer<'info>,
    amount: u64,
) -> Result<()> {
    token::transfer(
        CpiContext::new(
            token_program.key(),
            Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: owner.to_account_info() },
        ),
        amount,
    )
}

/// Moves `amount` out of a vault, signed by the config PDA.
pub fn pay_out<'info>(
    token_program: &Program<'info, Token>,
    vault: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    config: &Account<'info, Config>,
    amount: u64,
) -> Result<()> {
    let bump = [config.bump];
    let seeds: &[&[&[u8]]] = &[&[CONFIG_SEED, &bump]];
    token::transfer(
        CpiContext::new_with_signer(
            token_program.key(),
            Transfer { from: vault.to_account_info(), to: to.to_account_info(), authority: config.to_account_info() },
            seeds,
        ),
        amount,
    )
}
