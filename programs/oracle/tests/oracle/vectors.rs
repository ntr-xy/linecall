//! The on-chain reveal against `vectors/commitment.json`: the program, hashing with the SBF sha256 syscall, accepts
//! exactly each vector's (value, evidence root, status, salt) for that vector's commitment, refuses any tampered
//! field, and refuses each invalid reveal with the error `parallax_core::commitment::Reveal::new` gives it. The vectors bind arbitrary round and verifier addresses, so the Round and Verifier accounts are placed at
//! those addresses as fixtures; the Commit is at its real PDA.

use anchor_lang::prelude::Pubkey;
use oracle::error::OracleError;
use oracle::state::*;
use parallax_core::commitment::{InvalidReveal, Reveal};
use parallax_core::status::ReadingStatus;
use serde_json::Value;
use solana_keypair::Keypair;
use solana_signer::Signer;

use crate::common::*;

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../vectors/commitment.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn status_code(name: &str) -> u8 {
    ReadingStatus::ALL.into_iter().find(|s| s.name() == name).unwrap_or_else(|| panic!("status {name}")).code()
}

struct Fixture {
    round: Pubkey,
    verifier: Pubkey,
    operator: Keypair,
}

/// A round in its reveal phase at `round`, a verifier at `verifier`, and its unrevealed commit of `commitment`.
fn fixture(env: &mut Env, round: Pubkey, verifier: Pubkey, commitment: [u8; 32]) -> Fixture {
    let now = env.now();
    env.put(
        round,
        &Round {
            feed: Pubkey::new_unique(),
            window_start: now - 1_000,
            next_window_start: now - 400,
            spec_hash: tokyo_spec_hash(),
            spec_version: 1,
            quorum: 2,
            tolerance: PARAMS.tolerance,
            slash_amount: PARAMS.slash_amount,
            round_retention_secs: PARAMS.round_retention_secs,
            commit_start: now - 100,
            commit_end: now - 10,
            reveal_end: now + 1_000,
            commit_count: 1,
            reveal_count: 0,
            settled_count: 0,
            payer: Pubkey::new_unique(),
            bump: 255,
            settled_at: 0,
            reward_per_agreeing: 0,
            result: OutcomeRecord::from(Outcome::Pending),
            source: tokyo_source(),
            stats_epoch: 1,
        },
    );
    let operator = env.funded();
    env.put(
        verifier,
        &Verifier {
            authority: Pubkey::new_unique(),
            operator: operator.pubkey(),
            status: VerifierStatus::Approved,
            stake: PARAMS.min_stake,
            exposure: PARAMS.slash_amount,
            open_commits: 1,
            rounds_served: 0,
            agreements: 0,
            slashes: 0,
            slashed: 0,
            pending_rewards: 0,
            claimed: 0,
            bump: 255,
        },
    );
    let commit = commit_address(&round, &verifier);
    let bump =
        Pubkey::find_program_address(&[oracle::constants::COMMIT_SEED, round.as_ref(), verifier.as_ref()], &oracle::ID)
            .1;
    env.put(commit, &Commit { round, verifier, payer: operator.pubkey(), commitment, bump, reveal: None });
    Fixture { round, verifier, operator }
}

#[test]
fn reveal_accepts_exactly_the_golden_vectors() {
    let doc = vectors();
    let valid = doc["valid"].as_array().unwrap();
    assert_eq!(valid.len(), 4);
    let mut env = Env::new(PARAMS);
    for case in valid {
        let name = case["name"].as_str().unwrap();
        let round = Pubkey::new_from_array(hex32(case["round"].as_str().unwrap()));
        let verifier = Pubkey::new_from_array(hex32(case["verifier"].as_str().unwrap()));
        let value: u64 = case["value"].as_str().unwrap().parse().unwrap();
        let root = hex32(case["evidenceRoot"].as_str().unwrap());
        let status = status_code(case["status"].as_str().unwrap());
        let salt = hex32(case["salt"].as_str().unwrap());
        let commitment = hex32(case["commitment"].as_str().unwrap());
        let f = fixture(&mut env, round, verifier, commitment);
        let reveal = |env: &mut Env, value, root, status, salt| {
            env.try_reveal_raw(&f.operator, f.verifier, f.round, RawReveal { value, root, status, salt })
        };

        // Each field tampered on its own is refused. (A non-ok vector's value is 0: tamper its status to ok.)
        let (other_value, other_status) =
            if status == ReadingStatus::Ok.code() { (value ^ 1, status) } else { (value, ReadingStatus::Ok.code()) };
        let mut other_root = root;
        other_root[31] ^= 1;
        let mut other_salt = salt;
        other_salt[0] ^= 0x80;
        assert_err(reveal(&mut env, other_value, root, other_status, salt), OracleError::CommitmentMismatch);
        assert_err(reveal(&mut env, value, other_root, status, salt), OracleError::CommitmentMismatch);
        assert_err(reveal(&mut env, value, root, status, other_salt), OracleError::CommitmentMismatch);

        // The vector itself is accepted and recorded.
        assert_ok(reveal(&mut env, value, root, status, salt));
        let commit = env.get::<Commit>(&commit_address(&round, &verifier));
        assert_eq!(commit.reveal, Some(Revealed { value, evidence_root: root, status }), "{name}");
        assert_eq!(env.get::<Round>(&round).reveal_count, 1, "{name}");
    }
}

#[test]
fn reveal_refuses_the_invalid_vectors() {
    let doc = vectors();
    let base = &doc["valid"][0];
    let mut env = Env::new(PARAMS);
    let round = Pubkey::new_from_array(hex32(base["round"].as_str().unwrap()));
    let verifier = Pubkey::new_from_array(hex32(base["verifier"].as_str().unwrap()));
    let f = fixture(&mut env, round, verifier, hex32(base["commitment"].as_str().unwrap()));
    let invalid = doc["invalidReveal"].as_array().unwrap();
    assert_eq!(invalid.len(), 5);
    for case in invalid {
        let value: u64 = case["value"].as_str().unwrap().parse().unwrap();
        let status = status_code(case["status"].as_str().unwrap());
        let expected = match Reveal::new(value, ROOT_A, ReadingStatus::try_from(status).unwrap()) {
            Err(InvalidReveal::NotCommittable { .. }) => OracleError::StatusNotCommittable,
            Err(InvalidReveal::ValueWithoutOk { .. }) => OracleError::ValueWithoutOk,
            Ok(_) => panic!("{} is a valid reveal", case["name"]),
        };
        assert_err(
            env.try_reveal_raw(
                &f.operator,
                f.verifier,
                f.round,
                RawReveal { value, root: ROOT_A, status, salt: [7; 32] },
            ),
            expected,
        );
    }
    assert_eq!(env.get::<Commit>(&commit_address(&round, &verifier)).reveal, None);
}
