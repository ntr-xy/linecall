//! Account layouts. Other programs (the pm-AMM adapter, buckets) deserialize `Round` and read `Feed` directly through
//! this crate (`features = ["no-entrypoint"]`), so within a deployment the layouts are **append-only at the end**: new
//! fields go after the last field of an account and existing fields never move or change type. A layout that breaks
//! the rule ships as a fresh deployment at new program ids, never as an in-place upgrade. The source locator, the
//! operating hours and the stats epoch (`Feed::source`, its operator, `Feed::hours` and `Feed::stats_epoch` among the
//! fixed fields; `Round::source` and `Round::stats_epoch` appended) are such a layout: it ships at [`crate::ID`],
//! replacing the deployment at `FzYFZHm1g7LDijv1pU6ivMaopJ1o6Virw9rTjdaqbiYH`.
//!
//! `Round` is entirely fixed-width (its outcome is an [`OutcomeRecord`]), so every field has a fixed offset, pinned by
//! a test. Other accounts put their fixed-size fields first and strings last.

use anchor_lang::prelude::*;
use parallax_core::source::{SourceLocator, SOURCE_ID_CAPACITY};
use parallax_core::status::ReadingStatus;

use crate::constants::*;
use crate::error::OracleError;
use crate::histogram::RecordError;
use crate::schedule;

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

/// Which stream a feed watches (`parallax_core::source`): its binary form's fields, `platform || id_len || id`
/// (34 bytes, the id's bytes then zeros). The spec names the camera by its view, so the locator lives on the Feed,
/// where its source operator can follow a stream that rotates ids, and each Round snapshots it at open.
///
/// Instruction data is only bytes: an instruction takes one through [`SourceLocatorParts::checked`], which accepts
/// exactly what `SourceLocator::from_parts` accepts. Only checked values are stored.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct SourceLocatorParts {
    /// `parallax_core::source::Platform` code.
    pub platform: u8,
    pub id_len: u8,
    pub id: [u8; SOURCE_ID_CAPACITY],
}

impl SourceLocatorParts {
    /// The same parts, if they are a valid locator (`InvalidSource` otherwise).
    pub fn checked(&self) -> Result<Self> {
        SourceLocator::from_parts(self.platform, self.id_len, self.id)
            .map(Self::from)
            .map_err(|_| error!(OracleError::InvalidSource))
    }
}

impl From<SourceLocator> for SourceLocatorParts {
    fn from(locator: SourceLocator) -> Self {
        Self { platform: locator.platform().code(), id_len: locator.id_len(), id: *locator.id_field() }
    }
}

/// Protocol parameters, set by the config authority. Rounds and feeds snapshot what they use, so a change applies
/// to feeds registered and rounds opened afterwards.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConfigParams {
    /// Stake a verifier needs beyond its exposure to commit (see `Verifier::exposure`).
    pub min_stake: u64,
    /// Bond a feed creator deposits at registration; returned when the feed retires.
    pub feed_bond: u64,
    /// Stake moved to the treasury per penalty (capped at the remaining stake). At most `min_stake`. Snapshotted
    /// into each round.
    pub slash_amount: u64,
    /// Quorum given to new feeds.
    pub quorum: u8,
    /// Tolerance given to new feeds.
    pub tolerance: Tolerance,
    /// Phase timing for new rounds.
    pub phases: PhaseDurations,
    /// A settled round can be closed only this long after it settled (`Round::settled_at`). This is the window
    /// in which consumers (market programs, which resolve permissionlessly) must read it. At least
    /// `MIN_ROUND_RETENTION_SECS`; snapshotted into each round.
    pub round_retention_secs: u32,
    /// A round may open at most this long before its window starts.
    pub max_open_lead_secs: u32,
    /// Share of the reward vault's unallocated balance that a Final round of a rewarded feed allocates to its
    /// agreeing reveals, in basis points (1..=10000).
    pub allocation_bps: u16,
}

// ---------------------------------------------------------------------------------------------------------------------
// Config and reward pool

/// `["config"]`. Owns the stake vault, the reward vault and the treasury.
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
    pub treasury_bump: u8,
    /// Proposed by the authority; becomes the authority when it accepts.
    pub pending_authority: Option<Pubkey>,
}

/// `["pool"]`. Verifier rewards, allocated per round (see `crate::pool`). The reward vault
/// ([`reward_vault_address`]) holds `allocated` (owed to verifiers, not yet claimed) plus the unallocated rest
/// (market fees and deposits waiting for the next Final round).
#[account]
#[derive(InitSpace, Debug)]
pub struct RewardPool {
    /// Allocated to agreeing verifiers and not yet paid out.
    pub allocated: u64,
    /// Lifetime tokens paid out.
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
    /// Retired by its creator: no new rounds; the bond has been returned.
    Retired,
}

/// `["feed", name]`. A camera with a spec, a round cadence and its history under the current spec.
#[account]
#[derive(InitSpace, Debug)]
pub struct Feed {
    pub creator: Pubkey,
    /// When the feed was registered (unix seconds). No round exists for an earlier window.
    pub registered_at: i64,
    /// Bond held in the stake vault (0 once retired).
    pub bond: u64,
    pub status: FeedStatus,
    /// Whether its Final rounds are allocated rewards. Set by the config authority only, so a feed nobody vetted
    /// (say, a one-second cadence run by colluding verifiers) cannot drain the pool.
    pub rewarded: bool,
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
    /// Rounds opened, ever.
    pub rounds_opened: u64,
    /// In the current stats epoch (`Feed::stats_epoch`): rounds finalized with a value, rounds failed, and the
    /// hour-of-day histogram. A new epoch resets them; rounds opened in an earlier one still settle but are not
    /// recorded.
    pub clean_rounds: u64,
    pub failures: u64,
    /// Indexed by UTC hour of the window start.
    pub histogram: [HourStats; HOURS_PER_DAY],
    /// Short display tag (market names): the first `tag_len` bytes, ASCII letters, digits or '-'. See [`Feed::tag`].
    pub tag: [u8; MAX_FEED_TAG],
    pub tag_len: u8,
    pub bump: u8,
    /// The stream verifiers read. Rounds snapshot it at open; `set_feed_source` changes it, and `sync_round_source`
    /// brings an earlier round whose window has not started up to date.
    pub source: SourceLocatorParts,
    /// The only key that may call `set_feed_source`, and only while its appointer is the feed's custodian. Set by
    /// the custodian (`set_feed_source_operator`), so an unattended source watcher never holds the custodian's key.
    pub source_operator: Pubkey,
    /// Who appointed `source_operator`: the creator at registration, then whoever called `set_feed_source_operator`.
    /// The operator acts only while this is `Feed::custodian`, so any change of custody (vetting, unvetting, a new
    /// config authority) retires an operator the previous custodian appointed, until the new one appoints one.
    pub source_operator_appointer: Pubkey,
    /// Operating hours: bit h set when windows starting in UTC hour h are operating (`crate::schedule`). Only
    /// operating windows get rounds. Valid masks that fit the cadence only (`schedule::is_valid_hours`,
    /// `schedule::hours_fit_cadence`); set at registration, changed by the custodian (`set_feed_hours`).
    pub hours: u32,
    /// The feed's statistics epoch: 1 at registration, +1 whenever what its history measures changes (a new spec,
    /// `update_feed_spec`; new operating hours, `set_feed_hours`), which resets the statistics
    /// ([`Feed::start_stats_epoch`]). Rounds snapshot it at open; a settled round is recorded only if its epoch is
    /// the feed's current one. `spec_version` counts specs only.
    pub stats_epoch: u32,
    #[max_len(MAX_FEED_NAME)]
    pub name: String,
    #[max_len(MAX_SPEC_URI)]
    pub spec_uri: String,
}

/// Whether `tag` is a valid feed tag: 1..=`MAX_FEED_TAG` bytes of ASCII letters, digits or '-'.
pub fn is_valid_tag(tag: &str) -> bool {
    (1..=MAX_FEED_TAG).contains(&tag.len()) && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

impl Feed {
    /// The feed's tag. Only valid tags are stored (register_feed checks them), and only this program writes Feed
    /// accounts.
    pub fn tag(&self) -> &str {
        let len = (self.tag_len as usize).min(MAX_FEED_TAG);
        core::str::from_utf8(&self.tag[..len]).expect("register_feed stores ASCII tags only")
    }

    /// Who may change what the feed's markets will see (its spec, `update_feed_spec`; whether it keeps running,
    /// `retire_feed`; which windows run, `set_feed_hours`; who may change its source, `set_feed_source_operator`):
    /// its creator until the config authority
    /// vets the feed for rewards, then only the config authority. Markets open only on rewarded feeds, and a new spec or a retirement turns their following windows
    /// into failed ones, so a creator alone must not be able to push a rewarded feed's open markets towards NO.
    /// `set_feed_rewarded(false)` (config authority only) hands custody back to the creator: the config authority is
    /// trusted not to do that under open markets.
    pub fn custodian(&self, config: &Config) -> Pubkey {
        if self.rewarded {
            config.authority
        } else {
            self.creator
        }
    }

    /// Whether `window_start` is on this feed's cadence.
    pub fn is_aligned(&self, window_start: i64) -> bool {
        (window_start - self.offset_secs as i64).rem_euclid(self.cadence_secs as i64) == 0
    }

    /// Whether the window at `window_start` is in the feed's operating hours (`schedule::is_operating`).
    pub fn is_operating(&self, window_start: i64) -> bool {
        schedule::is_operating(self.hours, window_start)
    }

    /// The feed's first operating window starting strictly after `t`, under its current hours
    /// (`schedule::operating_window_at_or_after`). `NoOperatingWindow` if its cadence reaches none within the
    /// search horizon: never for hours that fit the cadence (`schedule::hours_fit_cadence`, which every feed's do),
    /// short of the end of time.
    pub fn next_operating_window_after(&self, t: i64) -> Result<i64> {
        t.checked_add(1)
            .and_then(|t| schedule::operating_window_at_or_after(self.cadence_secs, self.offset_secs, self.hours, t))
            .ok_or_else(|| error!(OracleError::NoOperatingWindow))
    }

    /// Starts a new stats epoch: clean rounds, failures and the hour-of-day histogram start over, and rounds opened
    /// so far are no longer recorded when they settle. The one rule for both changes that alter what the history
    /// measures: a new spec and new operating hours. (A history kept across an hours change could hide an outage:
    /// windows of an hour taken out while the feed is down are never opened, so never failures.)
    pub fn start_stats_epoch(&mut self) -> Result<()> {
        self.stats_epoch = self.stats_epoch.checked_add(1).ok_or(OracleError::Overflow)?;
        self.clean_rounds = 0;
        self.failures = 0;
        self.histogram = [HourStats::default(); HOURS_PER_DAY];
        Ok(())
    }

    /// Whether a round opened in stats epoch `round_epoch` is recorded in the feed's statistics when it settles: only
    /// in the epoch it was opened in.
    pub fn records_epoch(&self, round_epoch: u32) -> bool {
        round_epoch == self.stats_epoch
    }

    /// Records a value finalized for the window at `window_start` in the current stats epoch.
    pub fn record_value(&mut self, window_start: i64, value: u64) -> core::result::Result<(), RecordError> {
        self.histogram[hour_of_day(window_start)].record(value)?;
        self.clean_rounds = self.clean_rounds.checked_add(1).ok_or(RecordError::Overflow)?;
        Ok(())
    }

    /// Records a failed window at `window_start` in the current stats epoch: a round that failed at finalize, or one
    /// created after its window had started (never opened).
    pub fn record_failure(&mut self, window_start: i64) -> core::result::Result<(), RecordError> {
        self.histogram[hour_of_day(window_start)].record_failure()?;
        self.failures = self.failures.checked_add(1).ok_or(RecordError::Overflow)?;
        Ok(())
    }

    /// Failed rounds per recorded round in the current stats epoch (`failures / (clean_rounds + failures)`), in basis
    /// points: a property of the feed (outages, rate limits), not of the hour. `None` before any round is recorded.
    pub fn failure_rate_bps(&self) -> Option<u16> {
        let rounds = self.clean_rounds as u128 + self.failures as u128;
        (rounds > 0).then(|| (self.failures as u128 * BPS as u128 / rounds) as u16)
    }

    /// Rounds recorded in the current stats epoch, finalized or failed.
    pub fn recorded_rounds(&self) -> u128 {
        self.clean_rounds as u128 + self.failures as u128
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

/// Admission of a verifier to rounds. Registration is open (with stake); committing needs approval by the config
/// authority. Permissionless admission against real-value stake is post-hackathon; anyone can rerun and check
/// readings off-chain regardless.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerifierStatus {
    /// Registered, not yet approved.
    Pending,
    Approved,
    /// Approval withdrawn: commits already made still reveal and settle; no new commits.
    Revoked,
}

/// `["verifier", authority]`. The stake identity: commitments bind this account's address. The authority owns the
/// stake and may rotate the operator; the operator signs commits and reveals.
#[account]
#[derive(InitSpace, Debug)]
pub struct Verifier {
    pub authority: Pubkey,
    pub operator: Pubkey,
    pub status: VerifierStatus,
    /// Held in the stake vault.
    pub stake: u64,
    /// Σ `slash_amount` of the rounds this verifier has unsettled commits in: the most its open commits can cost.
    pub exposure: u64,
    /// Commits not yet settled.
    pub open_commits: u32,
    /// Settled commits.
    pub rounds_served: u64,
    /// Settled commits that agreed with a final value.
    pub agreements: u64,
    /// Penalties applied, and the stake they moved to the reward pool.
    pub slashes: u64,
    pub slashed: u64,
    /// Rewards credited from settled commits and not yet claimed.
    pub pending_rewards: u64,
    /// Lifetime rewards claimed.
    pub claimed: u64,
    pub bump: u8,
}

impl Verifier {
    /// Stake a commit needs: `min_stake` plus the exposure including the new commit. (Commit also needs approval.)
    pub fn commit_floor(min_stake: u64, exposure_after: u64) -> u128 {
        min_stake as u128 + exposure_after as u128
    }

    /// Stake that must stay in place: `min_stake + exposure` while any commit is open; nothing once none are.
    pub fn withdraw_floor(&self, min_stake: u64) -> u128 {
        if self.open_commits > 0 {
            min_stake as u128 + self.exposure as u128
        } else {
            0
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Round

/// Declares [`FailReason`] from one list of `Variant = code`, so the enum, [`FailReason::ALL`],
/// [`FailReason::code`] and [`FailReason::from_code`] cannot disagree: a variant without a code does not compile.
macro_rules! fail_reasons {
    ($($(#[doc = $doc:literal])* $variant:ident = $code:literal,)+) => {
        /// Why a round failed. Stored as one byte, its [`code`](FailReason::code) (append-only; codes never change).
        /// Borsh writes the variant position, which must equal the code: checked at compile time below, since
        /// Anchor's IDL rejects explicit discriminants.
        #[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
        pub enum FailReason {
            $($(#[doc = $doc])* $variant,)+
        }

        impl FailReason {
            pub const ALL: [FailReason; [$($code),+].len()] = [$(FailReason::$variant,)+];

            pub const fn code(self) -> u8 {
                match self {
                    $(FailReason::$variant => $code,)+
                }
            }

            pub const fn from_code(code: u8) -> Option<Self> {
                match code {
                    $($code => Some(FailReason::$variant),)+
                    _ => None,
                }
            }
        }

        // Codes are the variant positions 0, 1, 2, …, so the Borsh byte is the code.
        const _: () = {
            let mut i = 0;
            while i < FailReason::ALL.len() {
                assert!(FailReason::ALL[i].code() as usize == i);
                i += 1;
            }
        };
    };
}

fail_reasons! {
    /// Fewer reveals than the quorum.
    NoQuorum = 0,
    /// More non-ok reveals than ok reveals (the window was not observable).
    MajorityNotOk = 1,
    /// No evidence root is held by a strict majority of the ok reveals.
    EvidenceDisagreement = 2,
    /// Too few ok reveals on the majority root sit within tolerance of their median.
    ValueSpread = 3,
    /// The agreed value exceeds `MAX_VALUE`.
    ValueOutOfRange = 4,
    /// The round was created after its window had started, or on a retired feed: settled at once, no verifiers.
    NotOpened = 5,
}

/// A round's result. `Pending` until finalize. Read it with [`Round::outcome`]; it is stored as an
/// [`OutcomeRecord`].
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Pending,
    Final { value: u64, evidence_root: [u8; 32] },
    Failed { reason: FailReason },
}

/// Fixed-width storage of an [`Outcome`] (42 bytes): `tag` 0 Pending, 1 Final (`value`, `evidence_root`), 2 Failed
/// (`reason`, a `FailReason` code); unused fields are zero.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OutcomeRecord {
    pub tag: u8,
    pub value: u64,
    pub evidence_root: [u8; 32],
    pub reason: u8,
}

impl OutcomeRecord {
    pub const PENDING: u8 = 0;
    pub const FINAL: u8 = 1;
    pub const FAILED: u8 = 2;

    /// `None` for bytes no `From<Outcome>` produced.
    pub fn decode(&self) -> Option<Outcome> {
        match self.tag {
            Self::PENDING => Some(Outcome::Pending),
            Self::FINAL => Some(Outcome::Final { value: self.value, evidence_root: self.evidence_root }),
            Self::FAILED => FailReason::from_code(self.reason).map(|reason| Outcome::Failed { reason }),
            _ => None,
        }
    }
}

impl From<Outcome> for OutcomeRecord {
    fn from(outcome: Outcome) -> Self {
        match outcome {
            Outcome::Pending => Self::default(),
            Outcome::Final { value, evidence_root } => Self { tag: Self::FINAL, value, evidence_root, reason: 0 },
            Outcome::Failed { reason } => Self { tag: Self::FAILED, reason: reason.code(), ..Self::default() },
        }
    }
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

/// `["round", feed, window_start: i64 LE]`. Never re-keyed or retried; a consumer whose round fails follows
/// `next_window_start`.
///
/// **One round per operating window, within a horizon.** A window in the feed's operating hours gets exactly one round
/// if anyone opens it less than `OPEN_HORIZON_SECS` after the window starts ([`window_creatable`]); opened late (at or
/// after the start, or on a retired feed) it is created already `Failed { NotOpened }`. A window outside the hours
/// gets none. A round is closed only after `Round::retained_until`, at least `MIN_ROUND_RETENTION_SECS` after its
/// window started. So a missing account means ([`missing_round`]): outside the hours, once the window has started, no
/// round under them; before the open horizon, not opened yet; between the horizons, never opened; after the retention
/// horizon, unknown (never opened, or opened and since closed). Consumers must read a window before its retention
/// horizon.
///
/// Fixed-width: every field is at a fixed offset (see the layout test).
#[account]
#[derive(InitSpace, Debug)]
pub struct Round {
    pub feed: Pubkey,
    /// Unix seconds. A Reading's `window.startMs` is this × 1000.
    pub window_start: i64,
    /// The feed's next operating window, under its operating hours at open (`Feed::next_operating_window_after`):
    /// where a consumer goes when this window fails.
    pub next_window_start: i64,
    /// Snapshotted at open; never change.
    pub spec_hash: [u8; 32],
    pub spec_version: u32,
    pub quorum: u8,
    pub tolerance: Tolerance,
    pub slash_amount: u64,
    pub round_retention_secs: u32,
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
    /// When the round settled (unix seconds); meaningful once the outcome is settled. Starts the retention period.
    pub settled_at: i64,
    /// Reward allocated to each agreeing reveal at finalize (0 unless Final).
    pub reward_per_agreeing: u64,
    /// The outcome; read it with [`Round::outcome`].
    pub result: OutcomeRecord,
    /// The feed's source at open. Verifiers read this stream, taking it from the Round when they read. Brought up to
    /// date with the feed by `sync_round_source` while the round is pending and its window has not started; fixed
    /// from the window start.
    pub source: SourceLocatorParts,
    /// The feed's stats epoch at open (`Feed::stats_epoch`): the round is recorded in the feed's statistics only if it
    /// is still the feed's epoch when the round settles.
    pub stats_epoch: u32,
}

impl Round {
    /// The outcome. Fails (`UnknownOutcome`) only on bytes this program never writes.
    pub fn outcome(&self) -> Result<Outcome> {
        self.result.decode().ok_or_else(|| error!(OracleError::UnknownOutcome))
    }

    pub fn phase(&self, now: i64) -> Result<Phase> {
        Ok(match self.outcome()? {
            Outcome::Final { .. } => Phase::Final,
            Outcome::Failed { .. } => Phase::Failed,
            Outcome::Pending if now < self.window_start => Phase::Open,
            Outcome::Pending if now < self.commit_start => Phase::Observing,
            Outcome::Pending if now < self.commit_end => Phase::Commit,
            Outcome::Pending if now < self.reveal_end => Phase::Reveal,
            Outcome::Pending => Phase::Settling,
        })
    }

    /// The earliest time the round may be closed: `round_retention_secs` after the later of its settlement and its
    /// window start. Counting from the window start too means a round settled before its window (a retired feed's
    /// future window) is still kept until at least `MIN_ROUND_RETENTION_SECS` after the window started, so its
    /// window cannot be created again. `None` on overflow.
    ///
    /// The retention is at least `MIN_ROUND_RETENTION_SECS` whatever the round snapshotted, so rounds opened under an
    /// older, shorter retention keep the same guarantee.
    pub fn retained_until(&self) -> Option<i64> {
        let retention = self.round_retention_secs.max(MIN_ROUND_RETENTION_SECS);
        self.settled_at.max(self.window_start).checked_add(retention as i64)
    }

    /// Final or Failed.
    pub fn is_settled(&self) -> Result<bool> {
        Ok(self.outcome()? != Outcome::Pending)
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

/// Token account receiving slashed stake in `mint`; the config authority withdraws from it.
pub fn treasury_address(mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[TREASURY_SEED, mint.as_ref()], &crate::ID).0
}

pub fn feed_address(name: &str) -> Pubkey {
    Pubkey::find_program_address(&feed_seeds(name), &crate::ID).0
}

/// [`feed_address`] from the feed's own bump (`Feed::bump`) instead of a search for it, at a fixed cost: `None` if
/// `bump` gives no address. An account the oracle owns holding a `Feed` is one `register_feed` created at the
/// canonical bump it stores, so checking such an account's address with its stored bump checks it is the feed `name`.
pub fn feed_address_with_bump(name: &str, bump: u8) -> Option<Pubkey> {
    address_with_bump(&feed_seeds(name), bump)
}

fn feed_seeds(name: &str) -> [&[u8]; 2] {
    [FEED_SEED, name.as_bytes()]
}

/// The oracle's address for `seeds` and `bump`, if they give one (`create_program_address`: no search).
fn address_with_bump(seeds: &[&[u8]], bump: u8) -> Option<Pubkey> {
    let bump = [bump];
    let seeds: Vec<&[u8]> = seeds.iter().copied().chain([&bump[..]]).collect();
    Pubkey::create_program_address(&seeds, &crate::ID).ok()
}

pub fn verifier_address(authority: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[VERIFIER_SEED, authority.as_ref()], &crate::ID).0
}

/// Whether a round can still be created for the window starting at `window_start`, as far as time goes: less than
/// `OPEN_HORIZON_SECS` after its start. (`open_round` also requires the window to be on the feed's cadence, in its
/// operating hours, not before the feed, and within `max_open_lead_secs`.)
pub fn window_creatable(window_start: i64, now: i64) -> bool {
    now.saturating_sub(window_start) < OPEN_HORIZON_SECS as i64
}

/// What a missing round account for a feed's window means at `now` ([`missing_round`]).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MissingRound {
    /// The window may still get a round: it is creatable ([`window_creatable`]) and in the operating hours, or it has
    /// not started yet (its hour may operate again by then).
    NotOpenedYet,
    /// The window has started outside the feed's operating hours, so `open_round` refuses it, and no round of it can
    /// have been closed yet: it has no round, and gets none unless the hours change back before it stops being
    /// creatable (it would then open as never opened, `Failed { NotOpened }`).
    OutsideHours,
    /// An operating window that can no longer be created, and no round of it can have been closed yet: it never had
    /// a round (a failed window).
    NeverOpened,
    /// From the retention horizon: the window may have had a round that has since been closed.
    Unknown,
}

/// What a missing round account for the window starting at `window_start`, on a feed with operating hours `hours`,
/// proves at `now`. Until `MIN_ROUND_RETENTION_SECS` after the window starts no round of it can have been closed
/// (`Round::retained_until`), so the absence is the window's own: outside the hours it has no round once it has
/// started (`OutsideHours`), and before that it is only not opened yet, since the hours may change back by its start;
/// in them, it is not opened yet while creatable and was never opened after. From then on a round may have been opened
/// and closed (`Unknown`). Only operating windows can be never opened.
///
/// A consumer that counts `OutsideHours` as a failed window (a market rolling to the next one) so counts it no earlier
/// than the window's start: taking hours out cannot run a market through its windows faster than they occur.
pub fn missing_round(hours: u32, window_start: i64, now: i64) -> MissingRound {
    if now.saturating_sub(window_start) >= MIN_ROUND_RETENTION_SECS as i64 {
        MissingRound::Unknown
    } else if !schedule::is_operating(hours, window_start) && now >= window_start {
        MissingRound::OutsideHours
    } else if window_creatable(window_start, now) {
        MissingRound::NotOpenedYet
    } else {
        MissingRound::NeverOpened
    }
}

/// The round for `window_start` on `feed`, whether or not it has been opened yet.
pub fn round_address(feed: &Pubkey, window_start: i64) -> Pubkey {
    Pubkey::find_program_address(&round_seeds(feed, &window_start.to_le_bytes()), &crate::ID).0
}

/// [`round_address`] from the round's own bump (`Round::bump`) instead of a search for it, at a fixed cost: `None` if
/// `bump` gives no address. An account the oracle owns holding a `Round` is one `open_round` created at the canonical
/// bump it stores, so checking such an account's address with its stored bump checks it is this round. A round that
/// may not exist has no bump to take: [`round_address`] searches.
pub fn round_address_with_bump(feed: &Pubkey, window_start: i64, bump: u8) -> Option<Pubkey> {
    address_with_bump(&round_seeds(feed, &window_start.to_le_bytes()), bump)
}

fn round_seeds<'a>(feed: &'a Pubkey, window_start: &'a [u8; 8]) -> [&'a [u8]; 3] {
    [ROUND_SEED, feed.as_ref(), window_start]
}

pub fn commit_address(round: &Pubkey, verifier: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[COMMIT_SEED, round.as_ref(), verifier.as_ref()], &crate::ID).0
}

#[cfg(test)]
mod tests {
    use super::*;
    use anchor_lang::{AccountSerialize, Discriminator};

    #[test]
    fn addresses_from_a_stored_bump_are_the_searched_ones_for_the_canonical_bump_only() {
        let feed = feed_address("shinjuku-1");
        let (round, bump) = Pubkey::find_program_address(&round_seeds(&feed, &7_i64.to_le_bytes()), &crate::ID);
        assert_eq!(round_address(&feed, 7), round);
        assert_eq!(round_address_with_bump(&feed, 7, bump), Some(round));
        assert_ne!(round_address_with_bump(&feed, 7, bump.wrapping_sub(1)), Some(round));
        let bump = Pubkey::find_program_address(&feed_seeds("shinjuku-1"), &crate::ID).1;
        assert_eq!(feed_address_with_bump("shinjuku-1", bump), Some(feed));
        assert_ne!(feed_address_with_bump("shinjuku-1", bump.wrapping_sub(1)), Some(feed));
    }

    impl Round {
        fn default_for_tests() -> Self {
            Round {
                feed: Pubkey::default(),
                window_start: 0,
                next_window_start: 0,
                spec_hash: [0; 32],
                spec_version: 0,
                quorum: 0,
                tolerance: Tolerance { abs: 0, bps: 0 },
                slash_amount: 0,
                round_retention_secs: 0,
                commit_start: 0,
                commit_end: 0,
                reveal_end: 0,
                commit_count: 0,
                reveal_count: 0,
                settled_count: 0,
                payer: Pubkey::default(),
                bump: 0,
                settled_at: 0,
                reward_per_agreeing: 0,
                result: OutcomeRecord::default(),
                source: SourceLocatorParts { platform: 0, id_len: 0, id: [0; SOURCE_ID_CAPACITY] },
                stats_epoch: 0,
            }
        }
    }

    /// Every Round field at its documented offset (account bytes, including the 8-byte discriminator). Consumers
    /// may rely on these; changing one is a breaking layout change.
    #[test]
    fn round_layout_is_fixed() {
        let round = Round {
            feed: Pubkey::new_from_array([1; 32]),
            window_start: 0x0202_0202_0202_0202,
            next_window_start: 0x0303_0303_0303_0303,
            spec_hash: [4; 32],
            spec_version: 0x0505_0505,
            quorum: 6,
            tolerance: Tolerance { abs: 0x0707_0707, bps: 0x0808 },
            slash_amount: 0x0909_0909_0909_0909,
            round_retention_secs: 0x0a0a_0a0a,
            commit_start: 0x0b0b_0b0b_0b0b_0b0b,
            commit_end: 0x0c0c_0c0c_0c0c_0c0c,
            reveal_end: 0x0d0d_0d0d_0d0d_0d0d,
            commit_count: 0x0e0e,
            reveal_count: 0x0f0f,
            settled_count: 0x1010,
            payer: Pubkey::new_from_array([0x11; 32]),
            bump: 0x12,
            settled_at: 0x1313_1313_1313_1313,
            reward_per_agreeing: 0x1414_1414_1414_1414,
            result: OutcomeRecord { tag: 0x15, value: 0x1616_1616_1616_1616, evidence_root: [0x17; 32], reason: 0x18 },
            source: SourceLocatorParts { platform: 0x19, id_len: 0x1a, id: [0x1b; SOURCE_ID_CAPACITY] },
            stats_epoch: 0x1c1c_1c1c,
        };
        let mut bytes = Vec::new();
        round.try_serialize(&mut bytes).unwrap();
        assert_eq!(bytes.len(), 8 + Round::INIT_SPACE);
        assert_eq!(bytes.len(), 270);
        assert_eq!(bytes[..8], *Round::DISCRIMINATOR);
        // (offset, length, fill byte) for each field, in order; together they cover every byte after the
        // discriminator.
        let fields: [(usize, usize, u8); 28] = [
            (8, 32, 0x01),   // feed
            (40, 8, 0x02),   // window_start
            (48, 8, 0x03),   // next_window_start
            (56, 32, 0x04),  // spec_hash
            (88, 4, 0x05),   // spec_version
            (92, 1, 0x06),   // quorum
            (93, 4, 0x07),   // tolerance.abs
            (97, 2, 0x08),   // tolerance.bps
            (99, 8, 0x09),   // slash_amount
            (107, 4, 0x0a),  // round_retention_secs
            (111, 8, 0x0b),  // commit_start
            (119, 8, 0x0c),  // commit_end
            (127, 8, 0x0d),  // reveal_end
            (135, 2, 0x0e),  // commit_count
            (137, 2, 0x0f),  // reveal_count
            (139, 2, 0x10),  // settled_count
            (141, 32, 0x11), // payer
            (173, 1, 0x12),  // bump
            (174, 8, 0x13),  // settled_at
            (182, 8, 0x14),  // reward_per_agreeing
            (190, 1, 0x15),  // result.tag
            (191, 8, 0x16),  // result.value
            (199, 32, 0x17), // result.evidence_root
            (231, 1, 0x18),  // result.reason
            (232, 1, 0x19),  // source.platform
            (233, 1, 0x1a),  // source.id_len
            (234, 32, 0x1b), // source.id
            (266, 4, 0x1c),  // stats_epoch
        ];
        let mut next = 8;
        for (offset, len, fill) in fields {
            assert_eq!(offset, next, "fields are contiguous");
            assert!(bytes[offset..offset + len].iter().all(|&b| b == fill), "field at {offset}");
            next = offset + len;
        }
        assert_eq!(next, bytes.len());
    }

    /// Feed keeps its fixed-size fields first and its strings last, so the source locator, its operator, the
    /// operating hours and the stats epoch sit at fixed offsets; the account's size is pinned.
    #[test]
    fn feed_layout_puts_the_source_hours_and_epoch_before_the_strings() {
        assert_eq!(8 + Feed::INIT_SPACE, 1257);
        let feed = Feed {
            creator: Pubkey::default(),
            registered_at: 0,
            bond: 0,
            status: FeedStatus::Active,
            rewarded: false,
            spec_hash: [0; 32],
            spec_version: 0,
            cadence_secs: 0,
            offset_secs: 0,
            quorum: 0,
            tolerance: Tolerance { abs: 0, bps: 0 },
            rounds_opened: 0,
            clean_rounds: 0,
            failures: 0,
            histogram: [HourStats::default(); HOURS_PER_DAY],
            tag: [0; MAX_FEED_TAG],
            tag_len: 0,
            bump: 0x30,
            source: SourceLocatorParts { platform: 0x31, id_len: 0x32, id: [0x33; SOURCE_ID_CAPACITY] },
            source_operator: Pubkey::new_from_array([0x34; 32]),
            source_operator_appointer: Pubkey::new_from_array([0x35; 32]),
            hours: 0x3639_3a3b,
            stats_epoch: 0x3c3d_3e3f,
            name: "n".into(),
            spec_uri: "u".into(),
        };
        let mut bytes = Vec::new();
        feed.try_serialize(&mut bytes).unwrap();
        assert!(bytes[..910].iter().skip(8).all(|&b| b == 0), "fixed fields before bump");
        assert_eq!(bytes[910..913], [0x30, 0x31, 0x32]); // bump, source.platform, source.id_len
        assert!(bytes[913..945].iter().all(|&b| b == 0x33)); // source.id
        assert!(bytes[945..977].iter().all(|&b| b == 0x34)); // source_operator
        assert!(bytes[977..1009].iter().all(|&b| b == 0x35)); // source_operator_appointer
        assert_eq!(bytes[1009..1013], [0x3b, 0x3a, 0x39, 0x36]); // hours (u32 LE)
        assert_eq!(bytes[1013..1017], [0x3f, 0x3e, 0x3d, 0x3c]); // stats_epoch (u32 LE)
        assert_eq!(bytes[1017..], [1, 0, 0, 0, b'n', 1, 0, 0, 0, b'u']); // name, spec_uri
    }

    #[test]
    fn fail_reason_codes_are_fixed() {
        let codes: Vec<u8> = FailReason::ALL.iter().map(|r| r.code()).collect();
        assert_eq!(codes, vec![0, 1, 2, 3, 4, 5]);
        assert_eq!(
            FailReason::ALL,
            [
                FailReason::NoQuorum,
                FailReason::MajorityNotOk,
                FailReason::EvidenceDisagreement,
                FailReason::ValueSpread,
                FailReason::ValueOutOfRange,
                FailReason::NotOpened,
            ]
        );
        // Events carry the enum itself: its Borsh byte is the same code.
        for reason in FailReason::ALL {
            let mut bytes = Vec::new();
            anchor_lang::AnchorSerialize::serialize(&reason, &mut bytes).unwrap();
            assert_eq!(bytes, vec![reason.code()]);
            assert_eq!(FailReason::from_code(reason.code()), Some(reason));
        }
    }

    #[test]
    fn the_horizons_and_the_hours_split_a_missing_round() {
        use MissingRound::*;
        // 1_000_800 is 14:00 UTC.
        let (w, open, keep) = (1_000_800, OPEN_HORIZON_SECS as i64, MIN_ROUND_RETENTION_SECS as i64);
        let (all, fourteen, not_fourteen) = (schedule::ALL_HOURS, 1 << 14, schedule::ALL_HOURS & !(1 << 14));
        // (now, creatable, operating window, window outside the hours): outside the hours, a window is a failed one
        // only once it has started.
        for (now, creatable, operating, outside) in [
            (i64::MIN, true, NotOpenedYet, NotOpenedYet),
            (w - 600, true, NotOpenedYet, NotOpenedYet),
            (w - 1, true, NotOpenedYet, NotOpenedYet),
            (w, true, NotOpenedYet, OutsideHours),
            (w + open - 1, true, NotOpenedYet, OutsideHours),
            (w + open, false, NeverOpened, OutsideHours),
            (w + keep - 1, false, NeverOpened, OutsideHours),
            (w + keep, false, Unknown, Unknown),
            (i64::MAX, false, Unknown, Unknown),
        ] {
            assert_eq!(window_creatable(w, now), creatable, "{now}");
            assert_eq!((missing_round(all, w, now), missing_round(fourteen, w, now)), (operating, operating), "{now}");
            assert_eq!(missing_round(not_fourteen, w, now), outside, "{now}");
        }
    }

    #[test]
    fn a_round_is_retained_at_least_the_minimum_after_its_window_whatever_it_snapshotted() {
        let round = |round_retention_secs, settled_at| Round {
            feed: Pubkey::default(),
            window_start: 1_000_000,
            next_window_start: 1_000_600,
            spec_hash: [0; 32],
            spec_version: 1,
            quorum: 1,
            tolerance: Tolerance { abs: 0, bps: 0 },
            slash_amount: 0,
            round_retention_secs,
            commit_start: 0,
            commit_end: 0,
            reveal_end: 0,
            commit_count: 0,
            reveal_count: 0,
            settled_count: 0,
            payer: Pubkey::default(),
            bump: 0,
            settled_at,
            reward_per_agreeing: 0,
            result: OutcomeRecord::default(),
            source: SourceLocatorParts { platform: 0, id_len: 0, id: [0; SOURCE_ID_CAPACITY] },
            stats_epoch: 1,
        };
        let keep = MIN_ROUND_RETENTION_SECS as i64;
        assert_eq!(round(0, 1_000_300).retained_until(), Some(1_000_300 + keep));
        assert_eq!(round(6 * 3_600, 999_000).retained_until(), Some(1_000_000 + keep));
        assert_eq!(round(2 * MIN_ROUND_RETENTION_SECS, 1_000_300).retained_until(), Some(1_000_300 + 2 * keep));
    }

    #[test]
    fn outcomes_round_trip_through_the_record() {
        let outcomes = [Outcome::Pending, Outcome::Final { value: 57, evidence_root: [9; 32] }]
            .into_iter()
            .chain(FailReason::ALL.into_iter().map(|reason| Outcome::Failed { reason }));
        for outcome in outcomes {
            assert_eq!(OutcomeRecord::from(outcome).decode(), Some(outcome));
        }
        assert_eq!(OutcomeRecord { tag: 3, ..Default::default() }.decode(), None);
        let mut round = Round::default_for_tests();
        round.result = OutcomeRecord { tag: 3, ..Default::default() };
        let err = round.outcome().unwrap_err();
        assert_eq!(err, error!(OracleError::UnknownOutcome));
        assert!(round.phase(0).is_err() && round.is_settled().is_err());
        assert_eq!((OutcomeRecord::PENDING, OutcomeRecord::FINAL, OutcomeRecord::FAILED), (0, 1, 2));
        assert_eq!(OutcomeRecord { tag: OutcomeRecord::FAILED, reason: 6, ..Default::default() }.decode(), None);
    }
}
