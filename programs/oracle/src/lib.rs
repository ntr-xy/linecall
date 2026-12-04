//! Parallax oracle. Knows nothing about markets: feeds (a camera, a spec, a cadence), verifiers (staked identities),
//! one commit-reveal round per feed window, an hour-of-day histogram per feed, and a reward pool.
//!
//! Consumers (market programs) depend on this crate with `features = ["no-entrypoint"]` and read `state::Round` and
//! `state::Feed` directly (`state::round_address` and the other address helpers derive PDAs); `odds` holds the
//! opening-price and eligibility rules for markets. `consensus`, `histogram` and `odds` are pure.

use anchor_lang::prelude::*;

pub mod consensus;
pub mod constants;
pub mod error;
pub mod events;
pub mod histogram;
pub mod instructions;
pub mod odds;
pub mod state;

pub use instructions::*;
use state::ConfigParams;

declare_id!("CT5EgbVvsqW8djdcqxegf4PSXDZWs8AJ4NMrGiKwbbAa");

#[program]
pub mod oracle {
    use super::*;

    /// Creates the config, the reward pool and both vaults. Only the program's upgrade authority.
    pub fn init_config(ctx: Context<InitConfig>, params: ConfigParams) -> Result<()> {
        instructions::admin::handle_init_config(ctx, params)
    }

    /// Config authority only. Applies to feeds registered and rounds opened afterwards.
    pub fn update_config(ctx: Context<UpdateConfig>, params: ConfigParams) -> Result<()> {
        instructions::admin::handle_update_config(ctx, params)
    }

    pub fn register_feed(
        ctx: Context<RegisterFeed>,
        name: String,
        spec_hash: [u8; 32],
        spec_uri: String,
        cadence_secs: u32,
        offset_secs: u32,
    ) -> Result<()> {
        instructions::feed::handle_register_feed(ctx, name, spec_hash, spec_uri, cadence_secs, offset_secs)
    }

    pub fn update_feed_spec(ctx: Context<UpdateFeedSpec>, spec_hash: [u8; 32], spec_uri: String) -> Result<()> {
        instructions::feed::handle_update_feed_spec(ctx, spec_hash, spec_uri)
    }

    /// Creator only. The spec's bytes are unchanged, so the version is too.
    pub fn set_feed_spec_uri(ctx: Context<UpdateFeedSpec>, spec_uri: String) -> Result<()> {
        instructions::feed::handle_set_feed_spec_uri(ctx, spec_uri)
    }

    pub fn register_verifier(ctx: Context<RegisterVerifier>, operator: Pubkey, stake: u64) -> Result<()> {
        instructions::verifier::handle_register_verifier(ctx, operator, stake)
    }

    pub fn add_stake(ctx: Context<ChangeStake>, amount: u64) -> Result<()> {
        instructions::verifier::handle_add_stake(ctx, amount)
    }

    pub fn withdraw_stake(ctx: Context<ChangeStake>, amount: u64) -> Result<()> {
        instructions::verifier::handle_withdraw_stake(ctx, amount)
    }

    pub fn set_operator(ctx: Context<SetOperator>, operator: Pubkey) -> Result<()> {
        instructions::verifier::handle_set_operator(ctx, operator)
    }

    pub fn open_round(ctx: Context<OpenRound>, window_start: i64) -> Result<()> {
        instructions::round::handle_open_round(ctx, window_start)
    }

    pub fn commit(ctx: Context<CommitReading>, commitment: [u8; 32]) -> Result<()> {
        instructions::round::handle_commit(ctx, commitment)
    }

    pub fn reveal(
        ctx: Context<RevealReading>,
        value: u64,
        evidence_root: [u8; 32],
        status: u8,
        salt: [u8; 32],
    ) -> Result<()> {
        instructions::round::handle_reveal(ctx, value, evidence_root, status, salt)
    }

    /// Remaining accounts: every revealed commit of the round, in strictly ascending address order.
    pub fn finalize(ctx: Context<Finalize>) -> Result<()> {
        instructions::round::handle_finalize(ctx)
    }

    pub fn close_commit(ctx: Context<CloseCommit>) -> Result<()> {
        instructions::round::handle_close_commit(ctx)
    }

    pub fn close_round(ctx: Context<CloseRound>) -> Result<()> {
        instructions::round::handle_close_round(ctx)
    }

    pub fn deposit_rewards(ctx: Context<DepositRewards>, amount: u64) -> Result<()> {
        instructions::rewards::handle_deposit_rewards(ctx, amount)
    }

    pub fn claim_rewards(ctx: Context<ClaimRewards>) -> Result<()> {
        instructions::rewards::handle_claim_rewards(ctx)
    }
}
