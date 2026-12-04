//! Rounds open only on the feed's cadence, before their window, once; a spec change applies to later rounds only.

use oracle::error::OracleError;
use oracle::state::*;

use crate::common::*;

#[test]
fn rounds_open_on_the_cadence_before_the_window() {
    let mut env = Env::new(PARAMS);
    // Staggered by 2 minutes: windows at :02, :12, :22, …
    let (feed, _) = env.feed("tokyo-seibu", CADENCE, 120);
    let aligned = T0 + 120 + CADENCE as i64;
    assert_err(env.try_open_round(feed, T0 + CADENCE as i64), OracleError::WindowNotAligned);
    assert_err(env.try_open_round(feed, aligned + 1), OracleError::WindowNotAligned);
    assert_err(env.try_open_round(feed, aligned - 60), OracleError::WindowNotAligned);

    let round = env.open_round(feed, aligned);
    assert_eq!(env.get::<Round>(&round).next_window_start, aligned + CADENCE as i64);
    // One round per window.
    assert!(env.try_open_round(feed, aligned).is_err());
    assert_eq!(env.get::<Feed>(&feed).rounds_opened, 1);

    // A window that has started (or passed) can no longer be opened.
    let next = aligned + CADENCE as i64;
    env.warp_to(next);
    assert_err(env.try_open_round(feed, next), OracleError::WindowStarted);
    assert_err(env.try_open_round(feed, T0 + 120), OracleError::WindowStarted);
    assert_ok(env.try_open_round(feed, next + CADENCE as i64));

    let f = env.get::<Feed>(&feed);
    assert!(f.is_aligned(aligned) && !f.is_aligned(aligned + 1));
    assert_eq!(f.next_window_after(next), next + CADENCE as i64);
    assert_eq!(f.next_window_after(next - 1), next);
}

#[test]
fn registration_validates_the_feed() {
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    let spec = tokyo_spec_hash();
    assert_err(env.try_register_feed(&creator, "a", spec, 0, 0), OracleError::InvalidCadence);
    assert_err(env.try_register_feed(&creator, "a", spec, 600, 600), OracleError::InvalidCadence);
    assert_err(env.try_register_feed(&creator, "", spec, 600, 0), OracleError::InvalidFeedName);

    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let f = env.get::<Feed>(&feed);
    assert_eq!(f.name, "tokyo-yasukuni");
    assert_eq!((f.spec_hash, f.spec_version, f.bond), (spec, 1, PARAMS.feed_bond));
    assert_eq!((f.quorum, f.tolerance), (PARAMS.quorum, PARAMS.tolerance));
    assert_eq!(env.balance(&stake_vault_address(&env.mint)), PARAMS.feed_bond);
    // The name is the feed's identity.
    let other = env.funded();
    assert!(env.try_register_feed(&other, "tokyo-yasukuni", spec, CADENCE, 0).is_err());
}

#[test]
fn spec_updates_are_new_versions_and_open_rounds_keep_their_snapshot() {
    let mut env = Env::new(PARAMS);
    let (feed, creator) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let v1 = tokyo_spec_hash();
    let v2 = [0x22; 32];
    let early = env.open_round(feed, T0 + 600);

    let stranger = env.funded();
    assert_err(env.update_feed_spec(&stranger, feed, v2), OracleError::NotFeedCreator);
    assert_err(env.update_feed_spec(&creator, feed, v1), OracleError::SpecUnchanged);
    assert_ok(env.update_feed_spec(&creator, feed, v2));
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.spec_hash, f.spec_version), (v2, 2));
    assert!(f.spec_uri.ends_with(&hex::encode(v2)));

    // Moving the spec keeps its version; only the creator may, and the URI is validated.
    assert_err(env.set_feed_spec_uri(&stranger, feed, "https://elsewhere/x"), OracleError::NotFeedCreator);
    assert_err(env.set_feed_spec_uri(&creator, feed, ""), OracleError::InvalidSpecUri);
    assert_err(env.set_feed_spec_uri(&creator, feed, &"x".repeat(201)), OracleError::InvalidSpecUri);
    assert_ok(env.set_feed_spec_uri(&creator, feed, "https://elsewhere/x"));
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.spec_hash, f.spec_version, f.spec_uri.as_str()), (v2, 2, "https://elsewhere/x"));

    let late = env.open_round(feed, T0 + 1_200);
    let (early, late) = (env.get::<Round>(&early), env.get::<Round>(&late));
    assert_eq!((early.spec_hash, early.spec_version), (v1, 1));
    assert_eq!((late.spec_hash, late.spec_version), (v2, 2));
}
