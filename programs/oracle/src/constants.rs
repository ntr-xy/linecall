//! Seeds and protocol limits. PDAs:
//!
//! | Account | Seeds |
//! |---|---|
//! | Config | `["config"]` |
//! | RewardPool | `["pool"]` |
//! | stake vault (token account: stakes and feed bonds) | `["stake_vault", mint]` |
//! | reward vault (token account: the pool's tokens) | `["reward_vault", mint]` |
//! | treasury (token account: slashed stake) | `["treasury", mint]` |
//! | Feed | `["feed", name]` |
//! | Verifier | `["verifier", authority]` |
//! | Round | `["round", feed, window_start: i64 LE]` |
//! | Commit | `["commit", round, verifier]` |

pub const CONFIG_SEED: &[u8] = b"config";
pub const POOL_SEED: &[u8] = b"pool";
pub const STAKE_VAULT_SEED: &[u8] = b"stake_vault";
pub const REWARD_VAULT_SEED: &[u8] = b"reward_vault";
pub const TREASURY_SEED: &[u8] = b"treasury";
pub const FEED_SEED: &[u8] = b"feed";
pub const VERIFIER_SEED: &[u8] = b"verifier";
pub const ROUND_SEED: &[u8] = b"round";
pub const COMMIT_SEED: &[u8] = b"commit";

/// Longest feed name, in bytes (it is a PDA seed).
pub const MAX_FEED_NAME: usize = 32;
/// Longest feed tag, in bytes.
pub const MAX_FEED_TAG: usize = 8;
/// Longest spec URI, in bytes.
pub const MAX_SPEC_URI: usize = 200;

/// Most commits one round accepts (only approved verifiers commit). Finalize reads every revealed commit in one
/// transaction, so the bound is what keeps a round finalizable.
pub const MAX_COMMITS: u16 = 16;

/// Largest value a round can finalize with. The hour-of-day histogram keeps a sum of squares in a u128 and a sum in a
/// u64 per hour; values up to `u32::MAX` keep both exact for any `u32` sample count. A larger agreed value fails
/// the round (`FailReason::ValueOutOfRange`).
pub const MAX_VALUE: u64 = u32::MAX as u64;

/// How long after its window starts a round can still be created (`open_round`; opened at or after the start it is
/// `Failed { NotOpened }`). See [`crate::state::window_creatable`].
pub const OPEN_HORIZON_SECS: u32 = 6 * 3_600;

/// The least time a round is kept: it is closed no earlier than this long after the later of its settlement and its
/// window start (`Round::retained_until`), and `round_retention_secs` is at least this. Longer than
/// [`OPEN_HORIZON_SECS`], so between the two horizons a missing round of an operating window can only mean the window
/// never had one ([`crate::state::missing_round`]), and a closed window can never be reopened.
pub const MIN_ROUND_RETENTION_SECS: u32 = 12 * 3_600;
const _: () = assert!(OPEN_HORIZON_SECS < MIN_ROUND_RETENTION_SECS);

/// Basis-point denominator (tolerance, shrink weights, probabilities).
pub const BPS: u64 = 10_000;

pub const HOURS_PER_DAY: usize = 24;
pub const SECONDS_PER_HOUR: i64 = 3_600;
pub const SECONDS_PER_DAY: i64 = 86_400;
