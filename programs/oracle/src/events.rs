//! Events: the indexer's source of truth. Append-only, like the account layouts.

use anchor_lang::prelude::*;

use crate::state::{ConfigParams, Outcome, Tolerance, VerifierStatus};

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
    /// Reward shares minted (agreeing reveals of a Final round).
    pub shares: u16,
    /// Whether the feed's statistics recorded it (the round's spec version is the feed's current one).
    pub recorded: bool,
}

#[event]
pub struct CommitSettled {
    pub round: Pubkey,
    pub verifier: Pubkey,
    /// Reward share earned.
    pub rewarded: bool,
    /// Stake moved to the reward pool by a penalty (0 if none, or if the verifier had no stake left).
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
pub struct FeedRetired {
    pub feed: Pubkey,
    pub bond_returned: u64,
}

#[event]
pub struct VerifierStatusChanged {
    pub verifier: Pubkey,
    pub status: VerifierStatus,
}
