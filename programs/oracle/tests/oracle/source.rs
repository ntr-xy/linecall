//! Source locators: a feed's stream is validated at registration and snapshotted into each round at open.

use anchor_lang::prelude::Pubkey;
use anchor_lang::AnchorDeserialize;
use oracle::error::OracleError;
use oracle::events::{FeedRegistered, RoundOpened};
use oracle::state::*;
use parallax_core::source::{SourceLocator, SOURCE_ID_CAPACITY, SOURCE_LEN};
use serde_json::Value;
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

/// The one event `E` the transaction emitted.
fn one<E: anchor_lang::Discriminator + AnchorDeserialize>(meta: &litesvm::types::TransactionMetadata) -> E {
    let mut all = events::<E>(meta);
    assert_eq!(all.len(), 1, "expected exactly one event");
    all.pop().unwrap()
}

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

#[test]
fn open_round_snapshots_the_feed_s_source() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("jackson-hole", CADENCE, 0);
    let w1 = T0 + CADENCE as i64;

    // A round opened ahead of its window.
    let meta = assert_ok(env.try_open_round(feed, w1));
    let opened = round_address(&feed, w1);
    assert_eq!(env.get::<Round>(&opened).source, tokyo_source());
    let event = one::<RoundOpened>(&meta);
    assert_eq!((event.round, event.source), (opened, tokyo_source()));

    // A missed window, settled at once as NotOpened.
    env.warp_to(w1);
    let meta = assert_ok(env.try_open_round(feed, T0));
    let missed = round_address(&feed, T0);
    let r = env.get::<Round>(&missed);
    assert_eq!((r.outcome().unwrap(), r.source), (Outcome::Failed { reason: FailReason::NotOpened }, tokyo_source()));
    let event = one::<RoundOpened>(&meta);
    assert_eq!((event.round, event.source), (missed, tokyo_source()));
}
