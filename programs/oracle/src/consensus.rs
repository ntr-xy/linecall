//! The consensus rule: how a round's reveals become its outcome, and how each commit is settled against it.
//!
//! Let `ok` be the reveals with status ok and `bad` the others. Reveal admits only footage-derived statuses
//! (`ReadingStatus::is_footage_derived`), so on-chain `bad` reveals are view_mismatch: the verifier read the window
//! and found the camera's view did not match the spec. A round is **Final** iff, in order:
//! 1. `ok + bad ≥ quorum` (else `NoQuorum`);
//! 2. `bad ≤ ok` (else `MajorityNotOk`: a majority saw a mismatched view; the roots of bad reveals are not compared);
//! 3. one evidence root is held by a strict majority of the ok reveals (else `EvidenceDisagreement`);
//! 4. with `median` the lower median of the values of the ok reveals on that root, the reveals that [`agree`](agrees)
//!    with `(median, root)` number at least the quorum and are a strict majority of the ok reveals (else
//!    `ValueSpread`);
//! 5. `median ≤ MAX_VALUE` (else `ValueOutOfRange`).
//!
//! Only ok reveals count towards a root or a value; the strict majorities make the outcome unique.

use parallax_core::status::ReadingStatus;

use crate::constants::MAX_VALUE;
use crate::state::{FailReason, Outcome, Revealed, Tolerance};

/// Whether a reveal agrees with a final `(value, evidence_root)`: ok, same root, within tolerance of the value.
pub fn agrees(value: u64, evidence_root: &[u8; 32], tolerance: &Tolerance, reveal: &Revealed) -> bool {
    reveal.status == ReadingStatus::Ok.code()
        && reveal.evidence_root == *evidence_root
        && tolerance.within(value, reveal.value)
}

/// The outcome of a round from all of its reveals, and how many reveals agree with it (0 unless Final).
pub fn tally(reveals: &[Revealed], quorum: u8, tolerance: &Tolerance) -> (Outcome, usize) {
    let failed = |reason| (Outcome::Failed { reason }, 0);
    if reveals.len() < quorum as usize {
        return failed(FailReason::NoQuorum);
    }
    let ok: Vec<&Revealed> = reveals.iter().filter(|r| r.status == ReadingStatus::Ok.code()).collect();
    let bad = reveals.len() - ok.len();
    if bad > ok.len() {
        return failed(FailReason::MajorityNotOk);
    }
    let majority_of_ok = |count: usize| 2 * count > ok.len();
    // At most one root can hold a strict majority.
    let Some(root) = ok
        .iter()
        .map(|r| r.evidence_root)
        .find(|root| majority_of_ok(ok.iter().filter(|r| r.evidence_root == *root).count()))
    else {
        return failed(FailReason::EvidenceDisagreement);
    };
    let mut values: Vec<u64> = ok.iter().filter(|r| r.evidence_root == root).map(|r| r.value).collect();
    values.sort_unstable();
    let median = values[(values.len() - 1) / 2];
    let agreeing = ok.iter().filter(|r| agrees(median, &root, tolerance, r)).count();
    if agreeing < quorum as usize || !majority_of_ok(agreeing) {
        return failed(FailReason::ValueSpread);
    }
    if median > MAX_VALUE {
        return failed(FailReason::ValueOutOfRange);
    }
    (Outcome::Final { value: median, evidence_root: root }, agreeing)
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
    fn tally_outcome(reveals: &[Revealed], quorum: u8, tolerance: &Tolerance) -> Outcome {
        tally(reveals, quorum, tolerance).0
    }

    #[test]
    fn final_is_the_lower_median_of_the_majority_root() {
        assert_eq!(
            tally_outcome(&[ok(35, A), ok(36, A), ok(35, A)], 2, &TOL),
            Outcome::Final { value: 35, evidence_root: A }
        );
        assert_eq!(tally_outcome(&[ok(34, A), ok(36, A)], 2, &TOL), Outcome::Final { value: 34, evidence_root: A });
        // A minority on another root neither moves the median nor blocks the result.
        assert_eq!(
            tally_outcome(&[ok(10, A), ok(11, A), ok(1000, B), ok(12, A)], 2, &TOL),
            Outcome::Final { value: 11, evidence_root: A }
        );
        // The median is over the majority root only: over all ok reveals it would be 10.
        assert_eq!(
            tally_outcome(&[ok(10, A), ok(0, B), ok(11, A), ok(0, B), ok(12, A)], 2, &TOL),
            Outcome::Final { value: 11, evidence_root: A }
        );
    }

    #[test]
    fn agreeing_reveals_must_be_a_strict_majority_of_ok_reveals() {
        // Median 10: two agree, meeting the quorum of 2, but two of four is not a strict majority.
        assert_eq!(
            tally_outcome(&[ok(10, A), ok(10, A), ok(30, A), ok(30, A)], 2, &TOL),
            failed(FailReason::ValueSpread)
        );
        assert_eq!(
            tally_outcome(&[ok(10, A), ok(10, A), ok(11, A), ok(30, A)], 2, &TOL),
            Outcome::Final { value: 10, evidence_root: A }
        );
    }

    #[test]
    fn failure_reasons() {
        assert_eq!(tally_outcome(&[ok(35, A)], 2, &TOL), failed(FailReason::NoQuorum));
        assert_eq!(tally_outcome(&[], 1, &TOL), failed(FailReason::NoQuorum));
        // Non-ok reveals with differing roots fail the round as not observable, not as a root disagreement.
        assert_eq!(
            tally_outcome(
                &[ok(35, A), not_ok(ReadingStatus::MissingSegments, B), not_ok(ReadingStatus::FeedDown, [0; 32])],
                2,
                &TOL
            ),
            failed(FailReason::MajorityNotOk)
        );
        assert_eq!(tally_outcome(&[ok(35, A), ok(35, B)], 2, &TOL), failed(FailReason::EvidenceDisagreement));
        assert_eq!(
            tally_outcome(&[ok(35, A), ok(35, B), ok(35, [0xcc; 32])], 2, &TOL),
            failed(FailReason::EvidenceDisagreement)
        );
        assert_eq!(tally_outcome(&[ok(30, A), ok(35, A), ok(40, A)], 2, &TOL), failed(FailReason::ValueSpread));
        assert_eq!(
            tally_outcome(&[ok(MAX_VALUE + 1, A), ok(MAX_VALUE + 1, A)], 2, &TOL),
            failed(FailReason::ValueOutOfRange)
        );
    }

    #[test]
    fn non_ok_reveals_only_fail_a_round_by_outnumbering_ok_ones() {
        let down = not_ok(ReadingStatus::FeedDown, B);
        // A tie is not a majority of non-ok: the ok reveals decide among themselves.
        assert_eq!(
            tally(&[ok(35, A), ok(36, A), down, not_ok(ReadingStatus::ViewMismatch, [7; 32])], 2, &TOL),
            (Outcome::Final { value: 35, evidence_root: A }, 2)
        );
        // One ok against one non-ok: decided by the ok reveal alone, which is below a quorum of 2.
        assert_eq!(tally_outcome(&[ok(35, A), down], 2, &TOL), failed(FailReason::ValueSpread));
        assert_eq!(tally_outcome(&[ok(35, A), down], 1, &TOL), Outcome::Final { value: 35, evidence_root: A });
        assert_eq!(tally_outcome(&[ok(35, A), down, down], 1, &TOL), failed(FailReason::MajorityNotOk));
    }

    #[test]
    fn agreeing_count_is_returned_with_a_final_outcome() {
        assert_eq!(tally(&[ok(35, A), ok(36, A), ok(50, A)], 2, &TOL).1, 2);
        assert_eq!(tally(&[ok(35, A), ok(35, B)], 2, &TOL).1, 0);
    }

    #[test]
    fn agreeing_set_must_meet_quorum_and_majority() {
        // 2 of 3 agree: a strict majority but below a quorum of 3.
        assert_eq!(tally_outcome(&[ok(30, A), ok(31, A), ok(60, A)], 3, &TOL), failed(FailReason::ValueSpread));
        assert_eq!(
            tally_outcome(&[ok(30, A), ok(31, A), ok(60, A)], 2, &TOL),
            Outcome::Final { value: 31, evidence_root: A }
        );
    }

    #[test]
    fn relative_tolerance() {
        let tol = Tolerance { abs: 0, bps: 500 }; // 5%
        assert_eq!(tally_outcome(&[ok(100, A), ok(105, A)], 2, &tol), Outcome::Final { value: 100, evidence_root: A });
        assert_eq!(tally_outcome(&[ok(100, A), ok(106, A)], 2, &tol), failed(FailReason::ValueSpread));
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
