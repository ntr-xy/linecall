use anchor_lang::prelude::*;

use crate::histogram::RecordError;

/// Append-only: clients match on these codes.
#[error_code]
pub enum OracleError {
    #[msg("quorum must be at least 1 and at most MAX_COMMITS")]
    InvalidQuorum,
    #[msg("tolerance bps must be at most 10000")]
    InvalidTolerance,
    #[msg("every phase duration must be positive")]
    InvalidPhaseDurations,
    #[msg("feed name must be 1..=32 bytes")]
    InvalidFeedName,
    #[msg("spec URI must be 1..=200 bytes")]
    InvalidSpecUri,
    #[msg("cadence must be positive and the offset smaller than it")]
    InvalidCadence,
    #[msg("the new spec hash equals the current one")]
    SpecUnchanged,
    #[msg("only the feed creator may do this")]
    NotFeedCreator,
    #[msg("only the verifier's authority may do this")]
    NotVerifierAuthority,
    #[msg("only the verifier's operator may do this")]
    NotOperator,
    #[msg("amount must be positive")]
    ZeroAmount,
    #[msg("window start is not on the feed's cadence")]
    WindowNotAligned,
    #[msg("the round is not in its commit phase")]
    NotCommitPhase,
    #[msg("the round is not in its reveal phase")]
    NotRevealPhase,
    #[msg("the round can be finalized only after its reveal phase and only once")]
    NotSettlingPhase,
    #[msg("the round is not settled")]
    RoundNotSettled,
    #[msg("the round has MAX_COMMITS commits")]
    RoundFull,
    #[msg("the verifier's stake is below the minimum")]
    VerifierInactive,
    #[msg("this commit is already revealed")]
    AlreadyRevealed,
    #[msg("the reveal does not match the commitment")]
    CommitmentMismatch,
    #[msg("a reading that is not ok must reveal value 0")]
    ValueWithoutOk,
    #[msg("unknown reading status code")]
    UnknownStatus,
    #[msg("finalize needs exactly the round's revealed commits")]
    RevealCountMismatch,
    #[msg("finalize needs the revealed commits in strictly ascending address order")]
    CommitsNotAscending,
    #[msg("account is not a revealed commit of this round")]
    NotARevealedCommit,
    #[msg("the round still has unsettled commits")]
    CommitsOpen,
    #[msg("withdrawal would leave less than min_stake + exposure while commits are open, or exceeds the stake")]
    InsufficientStake,
    #[msg("arithmetic overflow")]
    Overflow,
    #[msg("the verifier has no pending rewards")]
    NothingToClaim,
    #[msg("the round's retention period has not passed")]
    RetentionNotOver,
    #[msg("the feed is not active")]
    FeedNotActive,
    #[msg("only the program's upgrade authority may create the config")]
    NotUpgradeAuthority,
    #[msg("only the config authority may do this")]
    NotConfigAuthority,
    #[msg("minimum stake must be positive")]
    InvalidMinStake,
    #[msg("stake below the minimum")]
    StakeBelowMinimum,
    #[msg("value exceeds MAX_VALUE")]
    ValueOutOfRange,
    #[msg("ineligible: the feed has too few clean rounds")]
    IneligibleFeedHistory,
    #[msg("ineligible: too few samples for this hour of day")]
    IneligibleHourHistory,
    #[msg("ineligible: the expected value for this hour of day is below the floor")]
    IneligibleExpectedValue,
    #[msg("ineligible: the threshold makes the outcome near-certain")]
    IneligibleThreshold,
    #[msg("the window starts further ahead than max_open_lead_secs")]
    WindowTooFar,
    #[msg("max_open_lead_secs must be positive")]
    InvalidOpenLead,
    #[msg("feed tag must be 1..=8 ASCII letters, digits or '-'")]
    InvalidFeedTag,
    #[msg("the verifier is not approved")]
    VerifierNotApproved,
    #[msg("the feed is not this round's feed")]
    WrongFeed,
    #[msg("the verifier is not this commit's verifier")]
    WrongVerifier,
    #[msg("the rent receiver is not the account's payer")]
    WrongPayer,
    #[msg("no authority change is pending for this signer")]
    NotPendingAuthority,
    #[msg("reward accounting overflowed")]
    RewardOverflow,
    #[msg("slash_amount must be at most min_stake")]
    InvalidSlashAmount,
    #[msg("round_retention_secs must be at least MIN_ROUND_RETENTION_SECS")]
    InvalidRetention,
    #[msg("allocation_bps must be 1..=10000")]
    InvalidAllocation,
    #[msg("the window started before the feed was registered")]
    WindowBeforeFeed,
    #[msg("the window started OPEN_HORIZON_SECS ago or more; its round can no longer be created")]
    WindowExpired,
    #[msg("the round's stored outcome is not one this program writes")]
    UnknownOutcome,
    #[msg("too many of the hour's rounds failed for a market to open on it")]
    IneligibleFailureRate,
    #[msg("only the feed's custodian may do this: its creator, or the config authority once it is rewarded")]
    NotCustodian,
    #[msg("only footage-derived statuses (ok, view_mismatch) may be revealed")]
    StatusNotCommittable,
    #[msg("not a valid source locator (parallax_core::source)")]
    InvalidSource,
    #[msg("the source operator must not be the default public key")]
    InvalidSourceOperator,
    #[msg("the new source equals the current one")]
    SourceUnchanged,
    #[msg("only the feed's source operator may do this")]
    NotSourceOperator,
    #[msg("the source operator was appointed by someone who is no longer the feed's custodian")]
    StaleSourceOperator,
    #[msg("the account is not the Round address of its feed and window")]
    NotCanonicalRound,
    #[msg("the round is settled")]
    RoundAlreadySettled,
    #[msg("the round's window has started; its source is fixed")]
    WindowStarted,
    #[msg("the round was opened under another spec than the feed's current one")]
    RoundSpecOutdated,
    #[msg("the round's source already equals the feed's")]
    RoundSourceInSync,
    #[msg("operating hours must be a non-zero mask of UTC hours 0..=23")]
    InvalidHours,
    #[msg("the window is outside the feed's operating hours")]
    WindowOutsideHours,
    #[msg("the feed's cadence reaches no operating window within the search horizon")]
    NoOperatingWindow,
    #[msg("the new operating hours equal the current ones")]
    HoursUnchanged,
    #[msg("a feed with a cadence above an hour must operate every hour")]
    HoursNeedHourlyCadence,
}

impl From<crate::pool::Overflow> for Error {
    fn from(_: crate::pool::Overflow) -> Self {
        error!(OracleError::RewardOverflow)
    }
}

impl From<RecordError> for Error {
    fn from(e: RecordError) -> Self {
        match e {
            RecordError::ValueOutOfRange => error!(OracleError::ValueOutOfRange),
            RecordError::Overflow => error!(OracleError::Overflow),
        }
    }
}
