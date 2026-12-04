//! Account layouts. Other programs (the pm-AMM adapter, buckets) deserialize `Round` and read `Feed` directly through
//! this crate (`features = ["no-entrypoint"]`), so the layouts are **append-only**: new fields go at the end of an
//! account, after its variable-length tail, and existing fields never move or change type. Within each account the
//! fixed-size fields come first, so their offsets are stable for `memcmp` filters.

use anchor_lang::prelude::*;
use parallax_core::status::ReadingStatus;

use crate::constants::*;

// ---------------------------------------------------------------------------------------------------------------------
// Shared value types

/// How far a reveal may sit from the median and still agree: `|value − median| ≤ max(abs, median · bps / 10000)`.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tolerance {
    pub abs: u32,
    /// At most 10000.
    pub bps: u16,
}

impl Tolerance {
    /// Largest allowed distance from `median`.
    pub fn allowed(&self, median: u64) -> u64 {
        // bps <= 10000, so the product over BPS is at most `median`.
        let relative = (median as u128 * self.bps as u128 / BPS as u128) as u64;
        relative.max(self.abs as u64)
    }

    pub fn within(&self, median: u64, value: u64) -> bool {
        value.abs_diff(median) <= self.allowed(median)
    }
}

/// Round timing, measured from the window start. Snapshotted into each Round as absolute deadlines.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PhaseDurations {
    /// Window start → commits open. Covers the window, its post-roll, segment availability and the reading itself.
    pub observe_secs: u32,
    /// Length of the commit phase.
    pub commit_secs: u32,
    /// Length of the reveal phase.
    pub reveal_secs: u32,
}

/// Protocol parameters, set by the config authority. Rounds and feeds snapshot what they use, so a change applies
/// to feeds registered and rounds opened afterwards.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConfigParams {
    /// Stake a verifier needs to commit.
    pub min_stake: u64,
    /// Bond a feed creator deposits at registration.
    pub feed_bond: u64,
    /// Stake moved to the reward pool per penalty (capped at the remaining stake).
    pub slash_amount: u64,
    /// Quorum given to new feeds.
    pub quorum: u8,
    /// Tolerance given to new feeds.
    pub tolerance: Tolerance,
    /// Phase timing for new rounds.
    pub phases: PhaseDurations,
    /// A settled round can be closed only this long after it settled (`Round::settled_at`). This is the window
    /// in which consumers (market programs, which resolve permissionlessly) must read it.
    pub round_retention_secs: u32,
}

// ---------------------------------------------------------------------------------------------------------------------
// Config and reward pool

/// `["config"]`. Owns both vaults.
#[account]
#[derive(InitSpace, Debug)]
pub struct Config {
    pub authority: Pubkey,
    /// The one mint of the protocol: verifier stakes, feed bonds and the reward pool. On devnet it is the pm-AMM
    /// collateral mint, so market creator fees fund the pool directly.
    pub mint: Pubkey,
    pub params: ConfigParams,
    pub bump: u8,
    pub stake_vault_bump: u8,
    pub reward_vault_bump: u8,
}

/// `["pool"]`. Verifier rewards: every agreeing reveal earns its verifier one share; a claim redeems all of a
/// verifier's shares for `vault_balance · shares / total_shares` of the reward vault at claim time. Fees and slashed
/// stake arrive in the reward vault ([`reward_vault_address`]), by `deposit_rewards` or a plain token transfer.
#[account]
#[derive(InitSpace, Debug)]
pub struct RewardPool {
    /// Shares earned and not yet claimed, across all verifiers.
    pub total_shares: u64,
    /// Lifetime totals, for display.
    pub shares_issued: u64,
    pub claimed: u64,
    pub bump: u8,
}

// ---------------------------------------------------------------------------------------------------------------------
// Feed and its hour-of-day histogram

/// One hour-of-day bin (UTC hour of the window start). Integer statistics of the finalized values in that hour,
/// plus the failures. See `crate::histogram` for the derived quantities.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HourStats {
    /// Final rounds in this hour.
    pub samples: u32,
    /// Failed rounds in this hour.
    pub failures: u32,
    /// Σ value over the samples (each value ≤ MAX_VALUE, so this cannot overflow for u32 samples).
    pub sum: u64,
    /// Σ value² over the samples.
    pub sum_sq: u128,
}

#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum FeedStatus {
    /// Rounds may open.
    Active,
}

/// `["feed", name]`. A camera with a spec, a round cadence and its history.
#[account]
#[derive(InitSpace, Debug)]
pub struct Feed {
    pub creator: Pubkey,
    /// Bond held in the stake vault.
    pub bond: u64,
    pub status: FeedStatus,
    /// Current spec. Rounds snapshot it at open.
    pub spec_hash: [u8; 32],
    /// 1 at registration, +1 per spec change.
    pub spec_version: u32,
    /// Windows start at `offset_secs + k · cadence_secs` (unix seconds).
    pub cadence_secs: u32,
    pub offset_secs: u32,
    /// Snapshotted into each round.
    pub quorum: u8,
    pub tolerance: Tolerance,
    pub rounds_opened: u64,
    /// Rounds finalized with a value.
    pub clean_rounds: u64,
    /// Rounds that failed.
    pub failures: u64,
    /// Indexed by UTC hour of the window start.
    pub histogram: [HourStats; HOURS_PER_DAY],
    pub bump: u8,
    #[max_len(MAX_FEED_NAME)]
    pub name: String,
    #[max_len(MAX_SPEC_URI)]
    pub spec_uri: String,
}

impl Feed {
    /// Whether `window_start` is on this feed's cadence.
    pub fn is_aligned(&self, window_start: i64) -> bool {
        (window_start - self.offset_secs as i64).rem_euclid(self.cadence_secs as i64) == 0
    }

    /// The first window on the cadence starting strictly after `t`.
    pub fn next_window_after(&self, t: i64) -> i64 {
        let cadence = self.cadence_secs as i64;
        let since = (t - self.offset_secs as i64).rem_euclid(cadence);
        t - since + cadence
    }

    /// Statistics for the hour of day containing `window_start`.
    pub fn hour_stats(&self, window_start: i64) -> &HourStats {
        &self.histogram[hour_of_day(window_start)]
    }
}

/// UTC hour of day (0..24) of a unix timestamp.
pub fn hour_of_day(unix_secs: i64) -> usize {
    (unix_secs.rem_euclid(SECONDS_PER_DAY) / SECONDS_PER_HOUR) as usize
}

// ---------------------------------------------------------------------------------------------------------------------
// Verifier

/// `["verifier", authority]`. The stake identity: commitments bind this account's address. The authority owns the
/// stake and may rotate the operator; the operator signs commits and reveals.
#[account]
#[derive(InitSpace, Debug)]
pub struct Verifier {
    pub authority: Pubkey,
    pub operator: Pubkey,
    /// Held in the stake vault.
    pub stake: u64,
    /// Commits not yet settled. Stake can be withdrawn only at zero.
    pub open_commits: u32,
    /// Settled commits.
    pub rounds_served: u64,
    /// Settled commits that agreed with a final value.
    pub agreements: u64,
    /// Penalties applied, and the stake they moved to the reward pool.
    pub slashes: u64,
    pub slashed: u64,
    /// Reward shares earned and not yet claimed.
    pub shares: u64,
    /// Lifetime rewards claimed.
    pub claimed: u64,
    pub bump: u8,
}

impl Verifier {
    /// A verifier may commit while its stake meets the minimum.
    pub fn is_active(&self, config: &Config) -> bool {
        self.stake >= config.params.min_stake
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Round

/// Why a round failed. Stored as one byte, the variant's position (append-only).
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailReason {
    /// Fewer reveals than the quorum.
    NoQuorum,
    /// Ok reveals are not a strict majority of reveals (the window was not observable).
    MajorityNotOk,
    /// No evidence root is held by a strict majority of reveals.
    EvidenceDisagreement,
    /// The reveals on the majority root are too spread: fewer than a strict majority of reveals (or fewer than
    /// the quorum) sit within tolerance of their median.
    ValueSpread,
    /// The agreed value exceeds `MAX_VALUE`.
    ValueOutOfRange,
}

/// A round's result. `Pending` until finalize.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Pending,
    Final { value: u64, evidence_root: [u8; 32] },
    Failed { reason: FailReason },
}

/// Where a round is at a given time. Derived from the deadlines and the outcome, never stored, so it is never stale.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Before the window: markets may open.
    Open,
    /// The window is running, or verifiers are reading it.
    Observing,
    /// Verifiers commit.
    Commit,
    /// Verifiers reveal.
    Reveal,
    /// Reveals are closed; waiting for finalize.
    Settling,
    Final,
    Failed,
}

/// `["round", feed, window_start: i64 LE]`. One round per feed window; never re-keyed or retried. A consumer whose
/// round fails follows `next_window_start`.
#[account]
#[derive(InitSpace, Debug)]
pub struct Round {
    pub feed: Pubkey,
    /// Unix seconds. A Reading's `window.startMs` is this × 1000.
    pub window_start: i64,
    /// The feed's next window on the cadence.
    pub next_window_start: i64,
    /// Snapshotted at open; never changes.
    pub spec_hash: [u8; 32],
    pub spec_version: u32,
    pub quorum: u8,
    pub tolerance: Tolerance,
    /// Commits are accepted in `[commit_start, commit_end)`, reveals in `[commit_end, reveal_end)`, finalize from
    /// `reveal_end`.
    pub commit_start: i64,
    pub commit_end: i64,
    pub reveal_end: i64,
    pub commit_count: u16,
    pub reveal_count: u16,
    /// Commits settled (rewarded or penalized) and closed after the outcome.
    pub settled_count: u16,
    /// Opened the round; gets the rent back at close.
    pub payer: Pubkey,
    pub bump: u8,
    pub outcome: Outcome,
    /// When finalize ran (unix seconds); meaningful once the outcome is settled. Starts the retention period.
    pub settled_at: i64,
}

impl Round {
    pub fn phase(&self, now: i64) -> Phase {
        match self.outcome {
            Outcome::Final { .. } => Phase::Final,
            Outcome::Failed { .. } => Phase::Failed,
            Outcome::Pending if now < self.window_start => Phase::Open,
            Outcome::Pending if now < self.commit_start => Phase::Observing,
            Outcome::Pending if now < self.commit_end => Phase::Commit,
            Outcome::Pending if now < self.reveal_end => Phase::Reveal,
            Outcome::Pending => Phase::Settling,
        }
    }

    /// Final or Failed.
    pub fn is_settled(&self) -> bool {
        self.outcome != Outcome::Pending
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Commit

/// What a verifier revealed. `status` is a `parallax_core::status::ReadingStatus` code; a non-ok status has value 0.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Revealed {
    pub value: u64,
    pub evidence_root: [u8; 32],
    pub status: u8,
}

impl Revealed {
    /// The status as the shared enum. Only valid codes are ever stored (reveal checks them).
    pub fn status(&self) -> core::result::Result<ReadingStatus, parallax_core::status::UnknownStatus> {
        ReadingStatus::try_from(self.status)
    }
}

/// `["commit", round, verifier]`. One verifier's commitment for one round.
#[account]
#[derive(InitSpace, Debug)]
pub struct Commit {
    pub round: Pubkey,
    pub verifier: Pubkey,
    /// Paid the rent (the operator at commit time); gets it back at close.
    pub payer: Pubkey,
    /// `parallax_core::commitment::commitment(round, verifier, reveal, salt)`.
    pub commitment: [u8; 32],
    pub bump: u8,
    /// Set by reveal.
    pub reveal: Option<Revealed>,
}

// ---------------------------------------------------------------------------------------------------------------------
// Addresses (seeds in `crate::constants`)

pub fn config_address() -> Pubkey {
    Pubkey::find_program_address(&[CONFIG_SEED], &crate::ID).0
}

pub fn pool_address() -> Pubkey {
    Pubkey::find_program_address(&[POOL_SEED], &crate::ID).0
}

/// Token account holding stakes and feed bonds in `mint` (the config's mint).
pub fn stake_vault_address(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[STAKE_VAULT_SEED, mint.as_ref()], &crate::ID).0
}

/// Token account of the reward pool in `mint` (the config's mint). Anyone may transfer `mint` tokens into it.
pub fn reward_vault_address(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[REWARD_VAULT_SEED, mint.as_ref()], &crate::ID).0
}

pub fn feed_address(name: &str) -> Pubkey {
    Pubkey::find_program_address(&[FEED_SEED, name.as_bytes()], &crate::ID).0
}

pub fn verifier_address(authority: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[VERIFIER_SEED, authority.as_ref()], &crate::ID).0
}

/// The round for `window_start` on `feed`, whether or not it has been opened yet.
pub fn round_address(feed: &Pubkey, window_start: i64) -> Pubkey {
    Pubkey::find_program_address(&[ROUND_SEED, feed.as_ref(), &window_start.to_le_bytes()], &crate::ID).0
}

pub fn commit_address(round: &Pubkey, verifier: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[COMMIT_SEED, round.as_ref(), verifier.as_ref()], &crate::ID).0
}
