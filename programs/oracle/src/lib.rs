//! Parallax oracle. Knows nothing about markets: feeds (a camera, a spec, a cadence), verifiers (staked identities),
//! one commit-reveal round per feed window, an hour-of-day histogram per feed, and a reward pool.
//!
//! Consumers (market programs) depend on this crate with `features = ["no-entrypoint"]` and read `state::Round` and
//! `state::Feed` directly (`state::round_address` and the other address helpers derive PDAs); `odds` holds the
//! opening-price and eligibility rules for markets, `schedule` a feed's windows and operating hours. `consensus`,
//! `histogram`, `odds` and `schedule` are pure.

use anchor_lang::prelude::*;

pub mod consensus;
pub mod constants;
pub mod error;
pub mod events;
pub mod histogram;
pub mod instructions;
pub mod odds;
pub mod pool;
pub mod schedule;
pub mod state;

pub use instructions::*;
use state::{ConfigParams, SourceLocatorParts, Tolerance};

declare_id!("2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ");

#[program]
pub mod oracle {
    use super::*;

    /// Creates the config, the reward pool and both vaults. Only the program's upgrade authority.
    pub fn init_config(ctx: Context<InitConfig>, params: ConfigParams) -> Result<()> {
        instructions::admin::handle_init_config(ctx, params)
    }

    /// Config authority only. Applies to feeds registered and rounds opened afterwards.
    pub fn update_config(ctx: Context<ConfigAuthority>, params: ConfigParams) -> Result<()> {
        instructions::admin::handle_update_config(ctx, params)
    }

    /// Config authority only: names the next authority (`None` cancels). It takes over when it accepts.
    pub fn propose_authority(ctx: Context<ConfigAuthority>, new_authority: Option<Pubkey>) -> Result<()> {
        instructions::admin::handle_propose_authority(ctx, new_authority)
    }

    pub fn accept_authority(ctx: Context<AcceptAuthority>) -> Result<()> {
        instructions::admin::handle_accept_authority(ctx)
    }

    /// Config authority only: moves slashed stake out of the treasury.
    pub fn withdraw_treasury(ctx: Context<WithdrawTreasury>, amount: u64) -> Result<()> {
        instructions::admin::handle_withdraw_treasury(ctx, amount)
    }

    /// Config authority only: admits a registered verifier to commit.
    pub fn approve_verifier(ctx: Context<SetVerifierStatus>) -> Result<()> {
        instructions::admin::handle_approve_verifier(ctx)
    }

    /// Config authority only: stops a verifier from committing (its open commits still settle).
    pub fn revoke_verifier(ctx: Context<SetVerifierStatus>) -> Result<()> {
        instructions::admin::handle_revoke_verifier(ctx)
    }

    /// Config authority only: a feed's quorum and tolerance for rounds opened afterwards.
    pub fn update_feed_terms(ctx: Context<FeedByConfigAuthority>, quorum: u8, tolerance: Tolerance) -> Result<()> {
        instructions::admin::handle_update_feed_terms(ctx, quorum, tolerance)
    }

    /// Config authority only: whether the feed's Final rounds are allocated rewards. Also who is the feed's custodian
    /// (`Feed::custodian`): unrewarding a feed hands its spec, retirement and source operator back to its creator.
    pub fn set_feed_rewarded(ctx: Context<FeedByConfigAuthority>, rewarded: bool) -> Result<()> {
        instructions::admin::handle_set_feed_rewarded(ctx, rewarded)
    }

    /// `tag`: 1..=8 ASCII letters, digits or '-', shown in market names. `hours`: the operating hours, a non-zero
    /// mask of UTC hours, every hour if the cadence is above an hour (`schedule`). `source`: a valid locator
    /// (`parallax_core::source`). `source_operator`: who may change the source (the creator may name itself).
    #[allow(clippy::too_many_arguments)] // one per instruction argument
    pub fn register_feed(
        ctx: Context<RegisterFeed>,
        name: String,
        tag: String,
        spec_hash: [u8; 32],
        spec_uri: String,
        cadence_secs: u32,
        offset_secs: u32,
        hours: u32,
        source: SourceLocatorParts,
        source_operator: Pubkey,
    ) -> Result<()> {
        instructions::feed::handle_register_feed(
            ctx,
            name,
            tag,
            spec_hash,
            spec_uri,
            cadence_secs,
            offset_secs,
            hours,
            source,
            source_operator,
        )
    }

    /// The feed's custodian (`Feed::custodian`): the active feed's operating hours, a non-zero mask of UTC hours (every
    /// hour if the cadence is above an hour). Starts a new stats epoch.
    pub fn set_feed_hours(ctx: Context<SetFeedHours>, hours: u32) -> Result<()> {
        instructions::feed::handle_set_feed_hours(ctx, hours)
    }

    /// The feed's custodian (`Feed::custodian`): names the key that may change the feed's source.
    pub fn set_feed_source_operator(ctx: Context<SetFeedSourceOperator>, operator: Pubkey) -> Result<()> {
        instructions::feed::handle_set_feed_source_operator(ctx, operator)
    }

    /// The feed's source operator only, while the custodian is who appointed it; the feed must be active. Rounds
    /// already open keep their snapshot until `sync_round_source`.
    pub fn set_feed_source(ctx: Context<SetFeedSource>, source: SourceLocatorParts) -> Result<()> {
        instructions::feed::handle_set_feed_source(ctx, source)
    }

    /// The feed's custodian (`Feed::custodian`): no new rounds; the bond goes back to the creator.
    pub fn retire_feed(ctx: Context<RetireFeed>) -> Result<()> {
        instructions::feed::handle_retire_feed(ctx)
    }

    /// The feed's custodian: the creator, or only the config authority once the feed is rewarded (`Feed::custodian`).
    pub fn update_feed_spec(ctx: Context<UpdateFeedSpec>, spec_hash: [u8; 32], spec_uri: String) -> Result<()> {
        instructions::feed::handle_update_feed_spec(ctx, spec_hash, spec_uri)
    }

    /// Creator only. The spec's bytes are unchanged, so the version is too.
    pub fn set_feed_spec_uri(ctx: Context<SetFeedSpecUri>, spec_uri: String) -> Result<()> {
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

    /// Permissionless: copies the feed's source onto one of its pending rounds whose window has not started, opened
    /// under the feed's current spec before its source last changed.
    pub fn sync_round_source(ctx: Context<SyncRoundSource>) -> Result<()> {
        instructions::round::handle_sync_round_source(ctx)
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
