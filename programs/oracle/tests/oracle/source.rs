//! Source locators: a feed's stream is validated at registration, named by its custodian's source operator, changed
//! only by that operator, snapshotted into each round at open, and re-pointed only on this feed's pending rounds
//! whose window has not started.

use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::Pubkey;
use anchor_lang::AnchorDeserialize;
use oracle::error::OracleError;
use oracle::events::{FeedRegistered, FeedSourceOperatorSet, FeedSourceUpdated, RoundOpened, RoundSourceSynced};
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
        env.try_set_feed_source(operator, feed, source(next))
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
    assert_err(env.try_set_feed_source(&admin, feed, source(JACKSON)), OracleError::NotSourceOperator);
    assert_err(env.try_set_feed_source(&creator, feed, source(JACKSON)), OracleError::NotSourceOperator);
    let stranger = env.funded();
    assert_err(env.try_set_feed_source(&stranger, feed, source(JACKSON)), OracleError::NotSourceOperator);

    // The source is checked and must change.
    let mut invalid = source(JACKSON);
    invalid.platform = 0;
    assert_err(env.try_set_feed_source(&operator, feed, invalid), OracleError::InvalidSource);
    assert_err(env.try_set_feed_source(&operator, feed, tokyo_source()), OracleError::SourceUnchanged);

    let meta = assert_ok(env.try_set_feed_source(&operator, feed, source(JACKSON_OLD)));
    let updated = one::<FeedSourceUpdated>(&meta);
    assert_eq!((updated.feed, updated.previous, updated.source), (feed, tokyo_source(), source(JACKSON_OLD)));
    assert_eq!(env.get::<Feed>(&feed).source, source(JACKSON_OLD));

    // A retired feed's source is final.
    let destination = env.token_account(&creator.pubkey(), 0);
    assert_ok(env.retire_feed(&admin, feed, destination));
    assert_err(env.try_set_feed_source(&operator, feed, source(JACKSON)), OracleError::FeedNotActive);
}

/// Account bytes of a round, to check a refused instruction left it as it was.
fn round_bytes(env: &Env, round: &Pubkey) -> Vec<u8> {
    env.svm.get_account(round).unwrap().data
}

#[test]
fn sync_round_source_brings_a_round_opened_before_a_change_up_to_date() {
    let mut env = Env::new(PARAMS);
    let (feed, operator) = operated_feed(&mut env, "jackson-hole");
    let w1 = T0 + CADENCE as i64;
    let before = env.open_round(feed, w1);
    let untouched = env.open_round(feed, w1 + CADENCE as i64);
    let untouched_bytes = round_bytes(&env, &untouched);

    // The stream rotates: the feed follows at once; rounds already open keep their snapshot until synced.
    assert_ok(env.try_set_feed_source(&operator, feed, source(JACKSON)));
    assert_eq!(env.get::<Round>(&before).source, tokyo_source());
    // A round opened after the change takes the new source at open, with nothing to sync.
    let after = env.open_round(feed, w1 + 2 * CADENCE as i64);
    assert_eq!(env.get::<Round>(&after).source, source(JACKSON));
    let after_bytes = round_bytes(&env, &after);
    assert_err(env.try_sync_round_source(after), OracleError::RoundSourceInSync);
    assert_eq!(round_bytes(&env, &after), after_bytes);

    // Anyone syncs the earlier round, up to the last second before its window: only its source changes.
    env.warp_to(w1 - 1);
    let bytes = round_bytes(&env, &before);
    let meta = assert_ok(env.try_sync_round_source(before));
    let synced = one::<RoundSourceSynced>(&meta);
    assert_eq!(
        (synced.round, synced.feed, synced.previous, synced.source),
        (before, feed, tokyo_source(), source(JACKSON))
    );
    let mut expected = bytes;
    expected[ROUND_SOURCE_OFFSET..].copy_from_slice(&encode(&source(JACKSON)));
    assert_eq!(round_bytes(&env, &before), expected);
    println!("sync_round_source: {} compute units", meta.compute_units_consumed);
    assert!(meta.compute_units_consumed < 20_000, "{}", meta.compute_units_consumed);
    // A round not synced is not touched.
    assert_eq!(round_bytes(&env, &untouched), untouched_bytes);
}

#[test]
fn sync_round_source_refuses_anything_but_this_feed_s_pending_unstarted_out_of_sync_rounds() {
    let mut env = Env::new(PARAMS);
    let (feed, operator) = operated_feed(&mut env, "jackson-hole");
    let (other_feed, other_operator) = operated_feed(&mut env, "tokyo-yasukuni");
    let admin = env.admin.insecure_clone();
    let w1 = T0 + CADENCE as i64;
    // Opened at its window start: settled at once (NotOpened).
    let settled = env.open_round(feed, T0);
    let started = env.open_round(feed, w1);
    let older_spec = env.open_round(feed, w1 + CADENCE as i64);
    assert_ok(env.update_feed_spec(&admin, feed, [0x22; 32]));
    let pending = env.open_round(feed, w1 + 2 * CADENCE as i64);
    let of_other_feed = env.open_round(other_feed, w1 + 2 * CADENCE as i64);
    assert_ok(env.try_set_feed_source(&operator, feed, source(JACKSON)));
    assert_ok(env.try_set_feed_source(&other_operator, other_feed, source(JACKSON)));
    env.warp_to(w1);
    // A copy of a pending round of this feed at an address that is not its PDA.
    let copy = Pubkey::new_unique();
    let pending_state = env.get::<Round>(&pending);
    env.put(copy, &pending_state);

    let cases: [(&str, Pubkey, Pubkey, Result<OracleError, ErrorCode>); 7] = [
        ("another feed's round", feed, of_other_feed, Ok(OracleError::WrongFeed)),
        ("a Round off its PDA", feed, copy, Ok(OracleError::NotCanonicalRound)),
        ("a Feed as the round", feed, other_feed, Err(ErrorCode::AccountDiscriminatorMismatch)),
        ("a settled round", feed, settled, Ok(OracleError::RoundAlreadySettled)),
        ("a started window", feed, started, Ok(OracleError::WindowStarted)),
        ("a round of an older spec", feed, older_spec, Ok(OracleError::RoundSpecOutdated)),
        ("this feed's round with the other feed", other_feed, pending, Ok(OracleError::WrongFeed)),
    ];
    for (name, feed_arg, round, expected) in cases {
        let bytes = env.svm.get_account(&round).unwrap().data;
        let result = env.try_sync_round_source_with(feed_arg, round);
        match expected {
            Ok(e) => assert_err(result, e),
            Err(e) => assert_anchor_err(result, e),
        }
        assert_eq!(env.svm.get_account(&round).unwrap().data, bytes, "{name}");
    }
    assert_ok(env.try_sync_round_source(pending));
    assert_eq!(env.get::<Round>(&pending).source, source(JACKSON));
    assert_err(env.try_sync_round_source(pending), OracleError::RoundSourceInSync);
}

/// The only settled rounds whose window has not started are a retired feed's future windows, created already failed
/// (NotOpened): the Pending check alone refuses them.
#[test]
fn sync_round_source_refuses_a_settled_round_whose_window_has_not_started() {
    let mut env = Env::new(PARAMS);
    let (feed, operator) = operated_feed(&mut env, "jackson-hole");
    let admin = env.admin.insecure_clone();
    let w1 = T0 + CADENCE as i64;
    // Pending, opened before the source change, so out of sync.
    let open = env.open_round(feed, w1);
    assert_ok(env.try_set_feed_source(&operator, feed, source(JACKSON)));
    let creator = env.get::<Feed>(&feed).creator;
    let destination = env.token_account(&creator, 0);
    assert_ok(env.retire_feed(&admin, feed, destination));
    // A future window of the retired feed: settled before it starts.
    let future = env.open_round(feed, w1 + CADENCE as i64);
    let r = env.get::<Round>(&future);
    assert!(r.is_settled().unwrap() && env.now() < r.window_start);
    let bytes = round_bytes(&env, &future);
    assert_err(env.try_sync_round_source(future), OracleError::RoundAlreadySettled);
    assert_eq!(round_bytes(&env, &future), bytes);
    // A retired feed's pending round still syncs: it runs to the end on the feed's last source.
    assert_ok(env.try_sync_round_source(open));
    assert_eq!(env.get::<Round>(&open).source, source(JACKSON));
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
    assert_ok(env.try_set_feed_source(&operator, feed, source(JACKSON)));
    assert_eq!(env.get::<Round>(&opened).source, tokyo_source());
    assert_err(env.try_sync_round_source(opened), OracleError::WindowStarted);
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
