//! Every way a round fails, and finalize refusing an incomplete or forged set of reveals.

use oracle::error::OracleError;
use oracle::state::*;
use parallax_core::status::ReadingStatus;

use anchor_lang::prelude::Pubkey;
use solana_signer::Signer;

use crate::common::*;

fn setup(n: usize) -> (Env, Pubkey, Vec<TestVerifier>) {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(n);
    (env, feed, vs)
}

/// Runs one round and checks the outcome, the feed's failure statistics, and that no reveal of a failed round is
/// rewarded or penalized while a missing reveal is penalized.
fn assert_fails(readings: &[Option<Reading>], reason: FailReason) {
    let (mut env, feed, vs) = setup(readings.len());
    let all: Vec<&TestVerifier> = vs.iter().collect();
    let (round, outcome) = env.run_round(feed, T0 + 600, &all, readings);
    assert_eq!(outcome, Outcome::Failed { reason });
    assert_eq!(env.get::<Round>(&round).phase(env.now()).unwrap(), Phase::Failed);
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.clean_rounds, f.failures), (0, 1));
    assert_eq!(f.histogram[9], HourStats { samples: 0, failures: 1, sum: 0, sum_sq: 0 });

    for (v, reading) in vs.iter().zip(readings) {
        assert_ok(env.try_close_commit(round, v.address));
        let verifier = env.get::<Verifier>(&v.address);
        assert_eq!(verifier.pending_rewards, 0);
        assert_eq!(verifier.slashes, reading.is_none() as u64, "{reason:?}");
    }
    assert_eq!(env.get::<RewardPool>(&pool_address()).allocated, 0);
}

#[test]
fn no_quorum() {
    // One reveal against a quorum of 2; the silent verifier is penalized.
    assert_fails(&[Some(Reading::ok(35, ROOT_A)), None], FailReason::NoQuorum);
    assert_fails(&[None, None], FailReason::NoQuorum);
}

#[test]
fn majority_not_ok_is_a_majority_of_view_mismatch_whatever_the_roots() {
    // Two verifiers found the view did not match the spec; their roots are not compared, so differing ones do not
    // make this a root disagreement.
    assert_fails(
        &[
            Some(Reading::ok(35, ROOT_A)),
            Some(Reading::failed(ReadingStatus::ViewMismatch, ROOT_B)),
            Some(Reading::failed(ReadingStatus::ViewMismatch, ROOT_C)),
        ],
        FailReason::MajorityNotOk,
    );
}

#[test]
fn statuses_not_derived_from_footage_cannot_be_revealed() {
    // A verifier that could not fetch the window abstains (parallax-core cannot even build such a reveal). One that
    // commits to feed_down or missing_segments anyway, with bytes of its own, is refused at reveal before its
    // commitment is checked, and so settles as a missing reveal: penalized.
    for status in [ReadingStatus::MissingSegments, ReadingStatus::FeedDown] {
        let (mut env, feed, vs) = setup(3);
        let round = env.open_round(feed, T0 + 600);
        let r = env.get::<Round>(&round);
        env.warp_to(r.commit_start);
        let ok = Reading::ok(35, ROOT_A);
        assert_ok(env.try_commit(&vs[0], round, &ok));
        assert_ok(env.try_commit(&vs[1], round, &ok));
        let op = vs[2].operator.insecure_clone();
        assert_ok(env.try_commit_with(&op, vs[2].address, round, [0x99; 32]));
        env.warp_to(r.commit_end);
        assert_ok(env.try_reveal(&vs[0], round, &ok));
        assert_ok(env.try_reveal(&vs[1], round, &ok));
        let refused = RawReveal { value: 0, root: ROOT_B, status: status.code(), salt: [7; 32] };
        assert_err(env.try_reveal_raw(&op, vs[2].address, round, refused), OracleError::StatusNotCommittable);
        assert_eq!(env.get::<Commit>(&commit_address(&round, &vs[2].address)).reveal, None, "{status:?}");

        env.warp_to(r.reveal_end);
        let all: Vec<&TestVerifier> = vs.iter().collect();
        assert_ok(env.try_finalize(round, &all[..2]));
        assert_eq!(env.get::<Round>(&round).outcome().unwrap(), Outcome::Final { value: 35, evidence_root: ROOT_A });
        assert_ok(env.try_close_commit(round, vs[2].address));
        assert_eq!(env.get::<Verifier>(&vs[2].address).slashes, 1, "{status:?}");
    }
}

#[test]
fn a_tie_with_non_ok_reveals_is_decided_by_the_ok_reveals() {
    // Two ok against two non-ok: the ok reveals agree, so the round is Final.
    let (mut env, feed, vs) = setup(4);
    let all: Vec<&TestVerifier> = vs.iter().collect();
    let readings = [
        Some(Reading::ok(35, ROOT_A)),
        Some(Reading::ok(36, ROOT_A)),
        Some(Reading::failed(ReadingStatus::ViewMismatch, ROOT_B)),
        Some(Reading::failed(ReadingStatus::ViewMismatch, ROOT_C)),
    ];
    assert_ok(env.deposit_rewards(100));
    let (round, outcome) = env.run_round(feed, T0 + 600, &all, &readings);
    assert_eq!(outcome, Outcome::Final { value: 35, evidence_root: ROOT_A });
    // The two agreeing reveals share the pool; the non-ok ones get nothing.
    assert_eq!(env.get::<Round>(&round).reward_per_agreeing, 50);
    // One ok against one non-ok: the single ok reveal is below the quorum of 2.
    assert_fails(
        &[Some(Reading::ok(35, ROOT_A)), Some(Reading::failed(ReadingStatus::ViewMismatch, ROOT_A))],
        FailReason::ValueSpread,
    );
}

#[test]
fn evidence_root_disagreement() {
    assert_fails(
        &[Some(Reading::ok(35, ROOT_A)), Some(Reading::ok(35, ROOT_B)), Some(Reading::ok(35, ROOT_C))],
        FailReason::EvidenceDisagreement,
    );
    assert_fails(&[Some(Reading::ok(35, ROOT_A)), Some(Reading::ok(35, ROOT_B))], FailReason::EvidenceDisagreement);
}

#[test]
fn spread_beyond_tolerance() {
    // Same footage, values 35, 40, 50 with tolerance ±2: only the median agrees with itself.
    assert_fails(
        &[Some(Reading::ok(35, ROOT_A)), Some(Reading::ok(40, ROOT_A)), Some(Reading::ok(50, ROOT_A))],
        FailReason::ValueSpread,
    );
}

#[test]
fn finalize_needs_exactly_the_revealed_commits_in_order() {
    let (mut env, feed, vs) = setup(3);
    let round = env.open_round(feed, T0 + 600);
    let other = env.open_round(feed, T0 + 1_200);
    let deadlines = env.get::<Round>(&round);
    env.warp_to(deadlines.commit_start);
    let reading = Reading::ok(35, ROOT_A);
    for v in &vs {
        assert_ok(env.try_commit(v, round, &reading));
    }
    env.warp_to(deadlines.commit_end);
    for v in &vs[..2] {
        assert_ok(env.try_reveal(v, round, &reading));
    }
    env.warp_to(deadlines.reveal_end);

    let mut revealed: Vec<_> = vs[..2].iter().map(|v| commit_address(&round, &v.address)).collect();
    revealed.sort();
    let unrevealed = commit_address(&round, &vs[2].address);

    // Leaving out a reveal (it could move the median) or adding the unrevealed commit.
    assert_err(env.try_finalize_with(round, &revealed[..1]), OracleError::RevealCountMismatch);
    assert_err(env.try_finalize_with(round, &[revealed[0], revealed[1], unrevealed]), OracleError::RevealCountMismatch);
    // Out of order, or one commit twice.
    assert_err(env.try_finalize_with(round, &[revealed[1], revealed[0]]), OracleError::CommitsNotAscending);
    assert_err(env.try_finalize_with(round, &[revealed[0], revealed[0]]), OracleError::CommitsNotAscending);
    // An unrevealed commit in place of a revealed one.
    let mut swapped = vec![revealed[0], unrevealed];
    swapped.sort();
    assert_err(env.try_finalize_with(round, &swapped), OracleError::NotARevealedCommit);
    // A non-commit account (the other round) in place of a commit.
    let mut forged = vec![revealed[0], other];
    forged.sort();
    assert!(env.try_finalize_with(round, &forged).is_err());

    assert_ok(env.try_finalize_with(round, &revealed));
    assert_eq!(env.get::<Round>(&round).outcome().unwrap(), Outcome::Final { value: 35, evidence_root: ROOT_A });
}

#[test]
fn finalize_refuses_commits_of_another_round() {
    let (mut env, feed, vs) = setup(2);
    let all: Vec<&TestVerifier> = vs.iter().collect();
    let reading = Reading::ok(35, ROOT_A);
    let (settled, _) = env.run_round(feed, T0 + 600, &all, &[Some(reading), Some(reading)]);
    // A second round with the same verifiers, finalized with the first round's (still open) commits.
    let round = env.open_round(feed, T0 + 1_200);
    let deadlines = env.get::<Round>(&round);
    env.warp_to(deadlines.commit_start);
    for v in &vs {
        assert_ok(env.try_commit(v, round, &reading));
    }
    env.warp_to(deadlines.commit_end);
    for v in &vs {
        assert_ok(env.try_reveal(v, round, &reading));
    }
    env.warp_to(deadlines.reveal_end);
    let mut foreign: Vec<_> = vs.iter().map(|v| commit_address(&settled, &v.address)).collect();
    foreign.sort();
    assert_err(env.try_finalize_with(round, &foreign), OracleError::NotARevealedCommit);
}

#[test]
fn reveal_is_checked_against_the_commitment() {
    let (mut env, feed, vs) = setup(1);
    let v = &vs[0];
    let round = env.open_round(feed, T0 + 600);
    let deadlines = env.get::<Round>(&round);
    env.warp_to(deadlines.commit_start);
    let reading = Reading::failed(ReadingStatus::ViewMismatch, ROOT_B);
    assert_ok(env.try_commit(v, round, &reading));
    env.warp_to(deadlines.commit_end);

    let op = v.operator.insecure_clone();
    let exact = reading.raw();
    let tampered = [
        (RawReveal { value: 1, ..exact }, OracleError::ValueWithoutOk), // a non-ok status carries value 0
        (RawReveal { status: 9, ..exact }, OracleError::UnknownStatus),
        (RawReveal { salt: [0x5a; 32], ..exact }, OracleError::CommitmentMismatch),
        (RawReveal { status: ReadingStatus::Ok.code(), ..exact }, OracleError::CommitmentMismatch),
        (RawReveal { status: ReadingStatus::MissingSegments.code(), ..exact }, OracleError::StatusNotCommittable),
        (RawReveal { root: ROOT_A, ..exact }, OracleError::CommitmentMismatch),
    ];
    for (raw, error) in tampered {
        assert_err(env.try_reveal_raw(&op, v.address, round, raw), error);
    }
    assert_ok(env.try_reveal_raw(&op, v.address, round, exact));
}

#[test]
fn a_round_holds_at_most_max_commits() {
    let n = oracle::constants::MAX_COMMITS as usize;
    let (mut env, feed, vs) = setup(n + 1);
    let round = env.open_round(feed, T0 + 600);
    env.warp_to(env.get::<Round>(&round).commit_start);
    let reading = Reading::ok(35, ROOT_A);
    for v in &vs[..n] {
        assert_ok(env.try_commit(v, round, &reading));
    }
    assert_err(env.try_commit(&vs[n], round, &reading), OracleError::RoundFull);
}

/// A revealed round on `feed` with two verifiers, ready to finalize, plus a second registered feed.
fn settling_round() -> (Env, Pubkey, Pubkey, Vec<TestVerifier>) {
    let (mut env, feed, vs) = setup(2);
    let round = env.open_round(feed, T0 + 600);
    let deadlines = env.get::<Round>(&round);
    let reading = Reading::ok(35, ROOT_A);
    env.warp_to(deadlines.commit_start);
    for v in &vs {
        assert_ok(env.try_commit(v, round, &reading));
    }
    env.warp_to(deadlines.commit_end);
    for v in &vs {
        assert_ok(env.try_reveal(v, round, &reading));
    }
    env.warp_to(deadlines.reveal_end);
    (env, feed, round, vs)
}

#[test]
fn finalize_refuses_a_commit_owned_by_another_program() {
    let (mut env, _, round, vs) = settling_round();
    let real: Vec<Pubkey> = vs.iter().map(|v| commit_address(&round, &v.address)).collect();
    // A byte-for-byte copy of a revealed commit of this round, at another address, owned by another program.
    let forged = Pubkey::new_unique();
    let mut account = env.svm.get_account(&real[0]).unwrap();
    account.owner = anchor_lang::system_program::ID;
    env.svm.set_account(forged, account).unwrap();
    let mut commits = vec![forged, real[1]];
    commits.sort();
    assert_err(env.try_finalize_with(round, &commits), OracleError::NotARevealedCommit);
}

#[test]
fn finalize_updates_only_the_rounds_feed() {
    let (mut env, _, round, vs) = settling_round();
    let (other_feed, _) = env.feed("tokyo-seibu", CADENCE, 0);
    let mut commits: Vec<Pubkey> = vs.iter().map(|v| commit_address(&round, &v.address)).collect();
    commits.sort();
    assert_err(env.try_finalize_with_feed(round, other_feed, &commits), OracleError::WrongFeed);
    assert_ok(env.try_finalize_with(round, &commits));
}

#[test]
fn close_commit_credits_only_the_commits_verifier_and_pays_only_its_payer() {
    let (mut env, _, round, vs) = settling_round();
    let all: Vec<&TestVerifier> = vs.iter().collect();
    assert_ok(env.try_finalize(round, &all));
    let commit = commit_address(&round, &vs[0].address);
    let payer = env.get::<Commit>(&commit).payer;
    let thief = env.funded();
    assert_err(env.try_close_commit_with(round, commit, vs[1].address, payer), OracleError::WrongVerifier);
    assert_err(env.try_close_commit_with(round, commit, vs[0].address, thief.pubkey()), OracleError::WrongPayer);
    assert_ok(env.try_close_commit_with(round, commit, vs[0].address, payer));
}

#[test]
fn close_round_pays_only_its_payer() {
    let (mut env, _, round, vs) = settling_round();
    let all: Vec<&TestVerifier> = vs.iter().collect();
    assert_ok(env.try_finalize(round, &all));
    for v in &vs {
        assert_ok(env.try_close_commit(round, v.address));
    }
    env.warp_to(env.get::<Round>(&round).settled_at + PARAMS.round_retention_secs as i64);
    let thief = env.funded();
    assert_err(env.try_close_round_with(round, thief.pubkey()), OracleError::WrongPayer);
    assert_ok(env.try_close_round(round));
}
