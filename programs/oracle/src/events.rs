//! Events: the indexer's source of truth. Append-only, like the account layouts.
//!
//! Every event is emitted with `emit_cpi!`, never `emit!`: as the data of a self-CPI signed by the event authority PDA
//! (`anchor_lang::event::EVENT_IX_TAG_LE`, then the event's discriminator and fields), so it is read from the
//! transaction's inner instructions. Program logs can be truncated by whatever else the transaction logs first;
//! inner instructions cannot. Whether the transaction succeeded is the reader's to check: a failed transaction's
//! inner instructions still record the CPIs that ran before it failed.

use anchor_lang::prelude::*;

use crate::state::{ConfigParams, Outcome, SourceLocatorParts, Tolerance, VerifierStatus};

#[event]
pub struct ConfigUpdated {
    pub params: ConfigParams,
}

#[event]
pub struct FeedRegistered {
    pub feed: Pubkey,
    pub creator: Pubkey,
    pub name: String,
    pub tag: String,
    pub spec_hash: [u8; 32],
    pub spec_uri: String,
    pub cadence_secs: u32,
    pub offset_secs: u32,
    pub bond: u64,
    pub source: SourceLocatorParts,
    pub source_operator: Pubkey,
    /// Operating hours (`Feed::hours`).
    pub hours: u32,
}

#[event]
pub struct FeedSpecUpdated {
    pub feed: Pubkey,
    pub spec_hash: [u8; 32],
    pub spec_version: u32,
    pub spec_uri: String,
}

#[event]
pub struct VerifierStakeChanged {
    pub verifier: Pubkey,
    pub authority: Pubkey,
    pub operator: Pubkey,
    pub stake: u64,
}

#[event]
pub struct RoundOpened {
    pub round: Pubkey,
    pub feed: Pubkey,
    pub window_start: i64,
    pub spec_hash: [u8; 32],
    pub commit_start: i64,
    pub commit_end: i64,
    pub reveal_end: i64,
    /// The round's source snapshot (the feed's source at open).
    pub source: SourceLocatorParts,
}

#[event]
pub struct Committed {
    pub round: Pubkey,
    pub verifier: Pubkey,
    pub commitment: [u8; 32],
}

#[event]
pub struct CommitRevealed {
    pub round: Pubkey,
    pub verifier: Pubkey,
    pub value: u64,
    pub evidence_root: [u8; 32],
    pub status: u8,
}

#[event]
pub struct RoundFinalized {
    pub round: Pubkey,
    pub feed: Pubkey,
    pub window_start: i64,
    pub outcome: Outcome,
    pub reveal_count: u16,
    /// Agreeing reveals, and the reward allocated to each (0 unless Final).
    pub agreeing: u16,
    pub reward_per_agreeing: u64,
    /// Whether the feed's statistics recorded it (the round's stats epoch is the feed's current one).
    pub recorded: bool,
}

#[event]
pub struct CommitSettled {
    pub round: Pubkey,
    pub verifier: Pubkey,
    /// The reveal agreed with the final value.
    pub agreed: bool,
    /// Reward credited to the verifier (its round's per-reveal allocation if it agreed).
    pub reward: u64,
    /// Stake moved to the treasury by a penalty (0 if none, or if the verifier had no stake left).
    pub slashed: u64,
    pub penalized: bool,
}

#[event]
pub struct RoundClosed {
    pub round: Pubkey,
}

#[event]
pub struct RewardsDeposited {
    pub depositor: Pubkey,
    pub amount: u64,
}

#[event]
pub struct RewardsClaimed {
    pub verifier: Pubkey,
    pub amount: u64,
}

#[event]
pub struct FeedTermsUpdated {
    pub feed: Pubkey,
    pub quorum: u8,
    pub tolerance: Tolerance,
}

#[event]
pub struct FeedRewardedSet {
    pub feed: Pubkey,
    pub rewarded: bool,
}

#[event]
pub struct FeedRetired {
    pub feed: Pubkey,
    pub bond_returned: u64,
}

#[event]
pub struct VerifierStatusChanged {
    pub verifier: Pubkey,
    pub status: VerifierStatus,
}

#[event]
pub struct AuthorityProposed {
    pub authority: Pubkey,
    pub proposed: Option<Pubkey>,
}

#[event]
pub struct AuthorityChanged {
    pub previous: Pubkey,
    pub authority: Pubkey,
}

#[event]
pub struct TreasuryWithdrawn {
    pub destination: Pubkey,
    pub amount: u64,
}

#[event]
pub struct FeedSourceOperatorSet {
    pub feed: Pubkey,
    pub previous: Pubkey,
    pub operator: Pubkey,
    /// The custodian that appointed it.
    pub appointer: Pubkey,
}

#[event]
pub struct FeedSourceUpdated {
    pub feed: Pubkey,
    pub previous: SourceLocatorParts,
    pub source: SourceLocatorParts,
}

#[event]
pub struct RoundSourceSynced {
    pub round: Pubkey,
    pub feed: Pubkey,
    pub previous: SourceLocatorParts,
    pub source: SourceLocatorParts,
}

/// The custodian changed the feed's operating hours (`Feed::hours`). Rounds already open keep running; windows from
/// now on are operating by the new mask.
#[event]
pub struct FeedHoursSet {
    pub feed: Pubkey,
    pub previous: u32,
    pub hours: u32,
}

/// The feed started a new stats epoch (`Feed::start_stats_epoch`, on a new spec or new operating hours): its clean
/// rounds, failures and hour-of-day histogram are reset, and rounds opened before are no longer recorded.
#[event]
pub struct FeedStatsEpochStarted {
    pub feed: Pubkey,
    pub stats_epoch: u32,
}
