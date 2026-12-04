//! Source locators: a feed's stream is validated at registration, named by its custodian's source operator, changed
//! only by that operator, snapshotted into each round at open, and re-pointed only on this feed's pending rounds
//! whose window has not started.

use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::instruction::AccountMeta;
use anchor_lang::{AnchorDeserialize, Space};
use oracle::error::OracleError;
use oracle::events::{FeedRegistered, FeedSourceOperatorSet, FeedSourceUpdated, RoundOpened};
use oracle::state::*;
use parallax_core::source::{SourceLocator, SOURCE_ID_CAPACITY, SOURCE_LEN};
use serde_json::Value;
use solana_keypair::Keypair;
use solana_signer::Signer;

use crate::common::*;

fn vectors() -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../vectors/source.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// The binary form's fields, unchecked, as instruction data carries them.
fn raw_parts(bytes: &[u8; SOURCE_LEN]) -> SourceLocatorParts {
    let mut id = [0u8; SOURCE_ID_CAPACITY];
    id.copy_from_slice(&bytes[2..]);
    SourceLocatorParts { platform: bytes[0], id_len: bytes[1], id }
}

fn encode(parts: &SourceLocatorParts) -> Vec<u8> {
    let mut out = vec![parts.platform, parts.id_len];
    out.extend_from_slice(&parts.id);
    out
}

/// Byte offset of `Round::source` in the account (see the layout test in `state.rs`).
const ROUND_SOURCE_OFFSET: usize = 232;

fn round_bytes(env: &Env, round: &Pubkey) -> Vec<u8> {
    env.svm.get_account(round).unwrap().data
}

/// The one event `E` the transaction emitted.
fn one<E: anchor_lang::Discriminator + AnchorDeserialize>(meta: &litesvm::types::TransactionMetadata) -> E {
    let mut all = events::<E>(meta);
    assert_eq!(all.len(), 1, "expected exactly one event");
    all.pop().unwrap()
}

const JACKSON: &str = "youtube:3MUS7A8OTXo";
const JACKSON_OLD: &str = "youtube:DoUOrTJbIu4";

#[test]
fn registration_stores_a_valid_source_and_refuses_every_invalid_vector() {
    let doc = vectors();
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    let spec = tokyo_spec_hash();

    let valid = doc["valid"].as_array().unwrap();
    assert!(!valid.is_empty());
    for (i, case) in valid.iter().enumerate() {
        let bytes = hex::decode(case["bytes"].as_str().unwrap()).unwrap();
        let parts = SourceLocatorParts::from(SourceLocator::decode(&bytes).unwrap());
        let name = format!("feed-{i}");
        let operator = Pubkey::new_unique();
        let meta = assert_ok(env.try_register_feed_with(&creator, &name, "t", spec, CADENCE, 0, parts, operator));
        let f = env.get::<Feed>(&feed_address(&name));
        assert_eq!((encode(&f.source), f.source_operator), (bytes, operator), "{}", case["name"]);
        let registered = one::<FeedRegistered>(&meta);
        assert_eq!((registered.source, registered.source_operator), (parts, operator));
    }

    // Every 34-byte invalid vector is refused by the program; the other lengths cannot be sent at all, since the
    // instruction's locator is fixed-width.
    let mut refused_on_chain = 0;
    for case in doc["invalidBytes"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let bytes = hex::decode(case["bytes"].as_str().unwrap()).unwrap();
        assert!(SourceLocator::decode(&bytes).is_err(), "{name}");
        match <&[u8; SOURCE_LEN]>::try_from(bytes.as_slice()) {
            Ok(fixed) => {
                let result = env.try_register_feed_with(
                    &creator,
                    "x",
                    "x",
                    spec,
                    CADENCE,
                    0,
                    raw_parts(fixed),
                    creator.pubkey(),
                );
                assert_err(result, OracleError::InvalidSource);
                refused_on_chain += 1;
            }
            Err(_) => {
                assert_eq!(case["reason"], "length", "{name}");
                assert!(SourceLocatorParts::try_from_slice(&bytes).is_err(), "{name}");
            }
        }
    }
    assert_eq!(refused_on_chain, 25);
    assert!(!env.exists(&feed_address("x")));

    // The source operator must be a real key.
    let result = env.try_register_feed_with(&creator, "x", "x", spec, CADENCE, 0, tokyo_source(), Pubkey::default());
    assert_err(result, OracleError::InvalidSourceOperator);
}

/// A rewarded feed (the config authority is its custodian) whose source operator the config authority appointed.
fn operated_feed(env: &mut Env, name: &str) -> (Pubkey, Keypair) {
    let (feed, _) = env.feed(name, CADENCE, 0);
    let operator = env.funded();
    let admin = env.admin.insecure_clone();
    assert_ok(env.set_feed_source_operator(&admin, feed, operator.pubkey()));
    (feed, operator)
}

#[test]
fn the_source_operator_is_appointed_by_the_custodian_only() {
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    assert_ok(env.try_register_feed(&creator, "tokyo-yasukuni", "tokyo", tokyo_spec_hash(), CADENCE, 0));
    let feed = feed_address("tokyo-yasukuni");
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.source_operator, f.source_operator_appointer), (creator.pubkey(), creator.pubkey()));
    let admin = env.admin.insecure_clone();
    let stranger = env.funded();
    let (first, second) = (Pubkey::new_unique(), Pubkey::new_unique());

    // Unrewarded: the creator is the custodian, not the config authority.
    assert_err(env.set_feed_source_operator(&stranger, feed, first), OracleError::NotCustodian);
    assert_err(env.set_feed_source_operator(&admin, feed, first), OracleError::NotCustodian);
    assert_err(env.set_feed_source_operator(&creator, feed, Pubkey::default()), OracleError::InvalidSourceOperator);
    let meta = assert_ok(env.set_feed_source_operator(&creator, feed, first));
    let set = one::<FeedSourceOperatorSet>(&meta);
    assert_eq!(
        (set.feed, set.previous, set.operator, set.appointer),
        (feed, creator.pubkey(), first, creator.pubkey())
    );
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.source_operator, f.source_operator_appointer), (first, creator.pubkey()));

    // Rewarded: only the config authority.
    assert_ok(env.set_feed_rewarded(&admin, feed, true));
    assert_err(env.set_feed_source_operator(&creator, feed, second), OracleError::NotCustodian);
    let meta = assert_ok(env.set_feed_source_operator(&admin, feed, second));
    assert_eq!(one::<FeedSourceOperatorSet>(&meta).appointer, admin.pubkey());
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.source_operator, f.source_operator_appointer), (second, admin.pubkey()));
}

/// The operator acts only while whoever appointed it is the custodian: every change of custody (vetting, unvetting,
/// a new config authority) retires the previous custodian's operator until the new custodian appoints one.
#[test]
fn an_operator_acts_only_while_its_appointer_is_the_custodian() {
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    assert_ok(env.try_register_feed(&creator, "jackson-hole", "jh", tokyo_spec_hash(), CADENCE, 0));
    let feed = feed_address("jackson-hole");
    let admin = env.admin.insecure_clone();
    // Each call asks for a source other than the current one.
    let change = |env: &mut Env, operator: &Keypair| {
        let next = if env.get::<Feed>(&feed).source == source(JACKSON) { JACKSON_OLD } else { JACKSON };
        env.try_set_feed_source(operator, feed, source(next), &[])
    };

    // Unrewarded: the creator appointed itself at registration.
    assert_ok(change(&mut env, &creator));

    // Vetting hands custody to the config authority: the creator's operator stops until the authority appoints.
    assert_ok(env.set_feed_rewarded(&admin, feed, true));
    assert_err(change(&mut env, &creator), OracleError::StaleSourceOperator);
    let watcher = env.funded();
    assert_ok(env.set_feed_source_operator(&admin, feed, watcher.pubkey()));
    assert_ok(change(&mut env, &watcher));

    // Unvetting hands it back: the authority's operator stops until the creator appoints.
    assert_ok(env.set_feed_rewarded(&admin, feed, false));
    assert_err(change(&mut env, &watcher), OracleError::StaleSourceOperator);
    assert_ok(env.set_feed_source_operator(&creator, feed, watcher.pubkey()));
    assert_ok(change(&mut env, &watcher));

    // A new config authority: the operator the old one appointed stops until the new one appoints.
    assert_ok(env.set_feed_rewarded(&admin, feed, true));
    assert_ok(env.set_feed_source_operator(&admin, feed, watcher.pubkey()));
    assert_ok(change(&mut env, &watcher));
    let new_admin = env.funded();
    assert_ok(env.propose_authority(&admin, Some(new_admin.pubkey())));
    assert_ok(env.accept_authority(&new_admin));
    assert_err(change(&mut env, &watcher), OracleError::StaleSourceOperator);
    assert_err(env.set_feed_source_operator(&admin, feed, watcher.pubkey()), OracleError::NotCustodian);
    assert_ok(env.set_feed_source_operator(&new_admin, feed, watcher.pubkey()));
    assert_ok(change(&mut env, &watcher));
}

#[test]
fn only_the_source_operator_changes_the_source_of_an_active_feed() {
    let mut env = Env::new(PARAMS);
    let (feed, creator) = env.feed("jackson-hole", CADENCE, 0);
    let admin = env.admin.insecure_clone();
    let operator = env.funded();
    assert_ok(env.set_feed_source_operator(&admin, feed, operator.pubkey()));

    // Neither the custodian nor the creator: they act by naming the operator.
    assert_err(env.try_set_feed_source(&admin, feed, source(JACKSON), &[]), OracleError::NotSourceOperator);
    assert_err(env.try_set_feed_source(&creator, feed, source(JACKSON), &[]), OracleError::NotSourceOperator);
    let stranger = env.funded();
    assert_err(env.try_set_feed_source(&stranger, feed, source(JACKSON), &[]), OracleError::NotSourceOperator);

    // The source is checked and must change.
    let mut invalid = source(JACKSON);
    invalid.platform = 0;
    assert_err(env.try_set_feed_source(&operator, feed, invalid, &[]), OracleError::InvalidSource);
    assert_err(env.try_set_feed_source(&operator, feed, tokyo_source(), &[]), OracleError::SourceUnchanged);

    let meta = assert_ok(env.try_set_feed_source(&operator, feed, source(JACKSON_OLD), &[]));
    let updated = one::<FeedSourceUpdated>(&meta);
    assert_eq!(
        (updated.feed, updated.previous, updated.source, updated.repointed),
        (feed, tokyo_source(), source(JACKSON_OLD), 0)
    );
    assert_eq!(env.get::<Feed>(&feed).source, source(JACKSON_OLD));

    // A retired feed's source is final.
    let destination = env.token_account(&creator.pubkey(), 0);
    assert_ok(env.retire_feed(&admin, feed, destination));
    assert_err(env.try_set_feed_source(&operator, feed, source(JACKSON), &[]), OracleError::FeedNotActive);
}

#[test]
fn set_feed_source_repoints_exactly_the_rounds_passed() {
    let mut env = Env::new(PARAMS);
    let (feed, operator) = operated_feed(&mut env, "jackson-hole");
    let rounds: Vec<Pubkey> = (1..=3).map(|k| env.open_round(feed, T0 + k * CADENCE as i64)).collect();
    let before: Vec<Vec<u8>> = rounds.iter().map(|r| round_bytes(&env, r)).collect();

    // One second before the first window starts, the first and third are re-pointed; the second is not passed.
    env.warp_to(T0 + CADENCE as i64 - 1);
    let meta = assert_ok(env.try_set_feed_source(&operator, feed, source(JACKSON), &[rounds[0], rounds[2]]));
    let updated = one::<FeedSourceUpdated>(&meta);
    assert_eq!(
        (updated.feed, updated.previous, updated.source, updated.repointed),
        (feed, tokyo_source(), source(JACKSON), 2)
    );

    for (i, round) in rounds.iter().enumerate() {
        let after = round_bytes(&env, round);
        // Only the source snapshot changes, and only on the rounds passed.
        assert_eq!(after.len(), 8 + Round::INIT_SPACE);
        assert_eq!(after[..ROUND_SOURCE_OFFSET], before[i][..ROUND_SOURCE_OFFSET], "round {i}");
        let expected = if i == 1 { tokyo_source() } else { source(JACKSON) };
        assert_eq!(after[ROUND_SOURCE_OFFSET..], encode(&expected), "round {i}");
        assert_eq!(env.get::<Round>(round).source, expected, "round {i}");
    }
    assert_eq!(env.get::<Feed>(&feed).source, source(JACKSON));
}

#[test]
fn set_feed_source_refuses_anything_but_this_feed_s_pending_unstarted_rounds() {
    let mut env = Env::new(PARAMS);
    let (feed, operator) = operated_feed(&mut env, "jackson-hole");
    let (other_feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    // Opened at its window start: settled at once (NotOpened).
    let settled = env.open_round(feed, T0);
    assert!(env.get::<Round>(&settled).is_settled().unwrap());
    let started = env.open_round(feed, T0 + CADENCE as i64);
    let pending = env.open_round(feed, T0 + 2 * CADENCE as i64);
    let of_other_feed = env.open_round(other_feed, T0 + 2 * CADENCE as i64);
    env.warp_to(T0 + CADENCE as i64);

    // A copy of a pending round of this feed at an address that is not its PDA.
    let copy = Pubkey::new_unique();
    let pending_state = env.get::<Round>(&pending);
    env.put(copy, &pending_state);
    let token_account = env.token_account(&operator.pubkey(), 0);

    let new = source(JACKSON);
    let writable = |r: Pubkey| AccountMeta::new(r, false);
    let cases: Vec<(&str, Vec<AccountMeta>, Result<OracleError, ErrorCode>)> = vec![
        ("another feed's round", vec![writable(of_other_feed)], Ok(OracleError::WrongFeed)),
        ("a started window", vec![writable(started)], Ok(OracleError::WindowStarted)),
        ("a settled round", vec![writable(settled)], Ok(OracleError::RoundAlreadySettled)),
        ("a Round off its PDA", vec![writable(copy)], Ok(OracleError::RoundNotRepointable)),
        ("a read-only round", vec![AccountMeta::new_readonly(pending, false)], Ok(OracleError::RoundNotRepointable)),
        ("another program's account", vec![writable(token_account)], Ok(OracleError::RoundNotRepointable)),
        ("a wallet", vec![writable(operator.pubkey())], Ok(OracleError::RoundNotRepointable)),
        ("this program's Feed", vec![writable(feed)], Err(ErrorCode::AccountDiscriminatorMismatch)),
        ("a duplicate", vec![writable(pending), writable(pending)], Ok(OracleError::DuplicateRound)),
        // One bad account fails the whole instruction, whatever comes before it.
        ("a good round then a bad one", vec![writable(pending), writable(started)], Ok(OracleError::WindowStarted)),
    ];
    for (name, rounds, expected) in cases {
        let result = env.try_set_feed_source_with(&operator, feed, new, &rounds);
        match expected {
            Ok(e) => assert_err(result, e),
            Err(e) => assert_anchor_err(result, e),
        }
        assert_eq!(env.get::<Feed>(&feed).source, tokyo_source(), "{name}");
        assert_eq!(env.get::<Round>(&pending).source, tokyo_source(), "{name}");
    }
    assert_ok(env.try_set_feed_source(&operator, feed, new, &[pending]));
    assert_eq!(env.get::<Round>(&pending).source, new);
}

#[test]
fn open_round_snapshots_the_feed_s_source_and_a_started_round_keeps_it() {
    let mut env = Env::new(PARAMS);
    let (feed, operator) = operated_feed(&mut env, "jackson-hole");
    let w1 = T0 + CADENCE as i64;

    // A round opened ahead of its window.
    let meta = assert_ok(env.try_open_round(feed, w1));
    let opened = round_address(&feed, w1);
    assert_eq!(env.get::<Round>(&opened).source, tokyo_source());
    let event = one::<RoundOpened>(&meta);
    assert_eq!((event.round, event.source), (opened, tokyo_source()));

    // The window starts; the operator then follows the stream to a new id. The started round keeps its snapshot.
    env.warp_to(w1);
    assert_ok(env.try_set_feed_source(&operator, feed, source(JACKSON), &[]));
    assert_eq!(env.get::<Round>(&opened).source, tokyo_source());
    assert_err(env.try_set_feed_source(&operator, feed, source(JACKSON_OLD), &[opened]), OracleError::WindowStarted);
    assert_eq!(env.get::<Round>(&opened).source, tokyo_source());

    // A missed window, settled at once as NotOpened, snapshots the source as of its opening.
    let meta = assert_ok(env.try_open_round(feed, T0));
    let missed = round_address(&feed, T0);
    let r = env.get::<Round>(&missed);
    assert_eq!((r.outcome().unwrap(), r.source), (Outcome::Failed { reason: FailReason::NotOpened }, source(JACKSON)));
    let event = one::<RoundOpened>(&meta);
    assert_eq!((event.round, event.source), (missed, source(JACKSON)));

    // And so does the next round opened ahead of its window.
    let next = env.open_round(feed, w1 + CADENCE as i64);
    assert_eq!(env.get::<Round>(&next).source, source(JACKSON));
}
