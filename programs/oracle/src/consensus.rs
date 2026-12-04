//! The consensus rule: how a round's reveals become its outcome, and how each commit is settled against it.
//!
//! With `n` reveals, a round is **Final** iff, in order:
//! 1. `n ≥ quorum` (else `NoQuorum`);
//! 2. ok reveals are a strict majority of the `n` (else `MajorityNotOk`, whatever roots the others carry: a
//!    verifier missing segments fetched a different subset, so its root legitimately differs);
//! 3. one evidence root is held by ok reveals that are a strict majority of the `n` (else `EvidenceDisagreement`);
//! 4. with `median` the lower median of those reveals' values, the reveals that [`agrees`] with
//!    `(median, root)` are a strict majority of the `n` and at least the quorum (else `ValueSpread`);
//! 5. `median ≤ MAX_VALUE` (else `ValueOutOfRange`).
//!
//! The strict majorities make the outcome unique. Non-ok reveals never count towards a root or a value.

use parallax_core::status::ReadingStatus;

use crate::constants::MAX_VALUE;
use crate::state::{FailReason, Outcome, Revealed, Tolerance};

/// Whether a reveal agrees with a final `(value, evidence_root)`: ok, same root, within tolerance of the value.
pub fn agrees(value: u64, evidence_root: &[u8; 32], tolerance: &Tolerance, reveal: &Revealed) -> bool {
    reveal.status == ReadingStatus::Ok.code()
        && reveal.evidence_root == *evidence_root
        && tolerance.within(value, reveal.value)
}

/// The outcome of a round from all of its reveals.
pub fn tally(reveals: &[Revealed], quorum: u8, tolerance: &Tolerance) -> Outcome {
    let n = reveals.len();
    let majority = |count: usize| 2 * count > n;
    let failed = |reason| Outcome::Failed { reason };

    if n < quorum as usize {
        return failed(FailReason::NoQuorum);
    }
    let ok: Vec<&Revealed> = reveals.iter().filter(|r| r.status == ReadingStatus::Ok.code()).collect();
    if !majority(ok.len()) {
        return failed(FailReason::MajorityNotOk);
    }
    // At most one root can hold a strict majority.
    let Some(root) = ok
        .iter()
        .map(|r| r.evidence_root)
        .find(|root| majority(ok.iter().filter(|r| r.evidence_root == *root).count()))
    else {
        return failed(FailReason::EvidenceDisagreement);
    };
    let mut values: Vec<u64> = ok.iter().filter(|r| r.evidence_root == root).map(|r| r.value).collect();
    values.sort_unstable();
    let median = values[(values.len() - 1) / 2];
    let agreeing = reveals.iter().filter(|r| agrees(median, &root, tolerance, r)).count();
    if !majority(agreeing) || agreeing < quorum as usize {
        return failed(FailReason::ValueSpread);
    }
    if median > MAX_VALUE {
        return failed(FailReason::ValueOutOfRange);
    }
    Outcome::Final { value: median, evidence_root: root }
}

/// What settling one commit does to its verifier.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Settlement {
    /// One reward share.
    Reward,
    /// One penalty (stake slashed into the reward pool).
    Penalty,
    /// Neither.
    Nothing,
}

/// Settles a commit against its round's outcome. A commit that was never revealed is penalized whatever the
/// outcome. In a Final round an agreeing reveal is rewarded and an ok reveal that does not agree is penalized; a
/// non-ok reveal (the verifier could not read the window) earns nothing. A Failed round rewards and penalizes no
/// reveal.
pub fn settle(outcome: &Outcome, tolerance: &Tolerance, reveal: Option<&Revealed>) -> Settlement {
    let Some(reveal) = reveal else {
        return Settlement::Penalty;
    };
    match outcome {
        Outcome::Final { value, evidence_root } if agrees(*value, evidence_root, tolerance, reveal) => {
            Settlement::Reward
        }
        Outcome::Final { .. } if reveal.status == ReadingStatus::Ok.code() => Settlement::Penalty,
        Outcome::Final { .. } | Outcome::Failed { .. } => Settlement::Nothing,
        Outcome::Pending => unreachable!("commits settle only after the round is settled"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOL: Tolerance = Tolerance { abs: 2, bps: 0 };
    const A: [u8; 32] = [0xaa; 32];
    const B: [u8; 32] = [0xbb; 32];

    fn ok(value: u64, root: [u8; 32]) -> Revealed {
        Revealed { value, evidence_root: root, status: ReadingStatus::Ok.code() }
    }
    fn not_ok(status: ReadingStatus, root: [u8; 32]) -> Revealed {
        Revealed { value: 0, evidence_root: root, status: status.code() }
    }
    fn failed(reason: FailReason) -> Outcome {
        Outcome::Failed { reason }
    }

    #[test]
    fn final_is_the_lower_median_of_the_majority_root() {
        assert_eq!(tally(&[ok(35, A), ok(36, A), ok(35, A)], 2, &TOL), Outcome::Final { value: 35, evidence_root: A });
        assert_eq!(tally(&[ok(34, A), ok(36, A)], 2, &TOL), Outcome::Final { value: 34, evidence_root: A });
        // A minority on another root neither moves the median nor blocks the result.
        assert_eq!(
            tally(&[ok(10, A), ok(11, A), ok(1000, B), ok(12, A)], 2, &TOL),
            Outcome::Final { value: 11, evidence_root: A }
        );
    }

    #[test]
    fn failure_reasons() {
        assert_eq!(tally(&[ok(35, A)], 2, &TOL), failed(FailReason::NoQuorum));
        assert_eq!(tally(&[], 1, &TOL), failed(FailReason::NoQuorum));
        // Non-ok reveals with differing roots fail the round as not observable, not as a root disagreement.
        assert_eq!(
            tally(
                &[ok(35, A), not_ok(ReadingStatus::MissingSegments, B), not_ok(ReadingStatus::FeedDown, [0; 32])],
                2,
                &TOL
            ),
            failed(FailReason::MajorityNotOk)
        );
        assert_eq!(tally(&[ok(35, A), ok(35, B)], 2, &TOL), failed(FailReason::EvidenceDisagreement));
        assert_eq!(
            tally(&[ok(35, A), ok(35, B), ok(35, [0xcc; 32])], 2, &TOL),
            failed(FailReason::EvidenceDisagreement)
        );
        assert_eq!(tally(&[ok(30, A), ok(35, A), ok(40, A)], 2, &TOL), failed(FailReason::ValueSpread));
        assert_eq!(tally(&[ok(MAX_VALUE + 1, A), ok(MAX_VALUE + 1, A)], 2, &TOL), failed(FailReason::ValueOutOfRange));
    }

    #[test]
    fn agreeing_set_must_meet_quorum_and_majority() {
        // 2 of 3 agree: a strict majority but below a quorum of 3.
        assert_eq!(tally(&[ok(30, A), ok(31, A), ok(60, A)], 3, &TOL), failed(FailReason::ValueSpread));
        assert_eq!(tally(&[ok(30, A), ok(31, A), ok(60, A)], 2, &TOL), Outcome::Final { value: 31, evidence_root: A });
    }

    #[test]
    fn relative_tolerance() {
        let tol = Tolerance { abs: 0, bps: 500 }; // 5%
        assert_eq!(tally(&[ok(100, A), ok(105, A)], 2, &tol), Outcome::Final { value: 100, evidence_root: A });
        assert_eq!(tally(&[ok(100, A), ok(106, A)], 2, &tol), failed(FailReason::ValueSpread));
    }

    #[test]
    fn settlement() {
        let fin = Outcome::Final { value: 35, evidence_root: A };
        assert_eq!(settle(&fin, &TOL, Some(&ok(36, A))), Settlement::Reward);
        assert_eq!(settle(&fin, &TOL, Some(&ok(40, A))), Settlement::Penalty);
        assert_eq!(settle(&fin, &TOL, Some(&ok(35, B))), Settlement::Penalty);
        assert_eq!(settle(&fin, &TOL, Some(&not_ok(ReadingStatus::FeedDown, A))), Settlement::Nothing);
        assert_eq!(settle(&fin, &TOL, None), Settlement::Penalty);
        let fail = failed(FailReason::ValueSpread);
        assert_eq!(settle(&fail, &TOL, Some(&ok(35, A))), Settlement::Nothing);
        assert_eq!(settle(&fail, &TOL, None), Settlement::Penalty);
    }
}
