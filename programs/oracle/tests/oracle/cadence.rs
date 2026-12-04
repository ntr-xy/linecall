//! Feeds: rounds open only on the cadence, ahead of their window but not too far, once; the tag; spec versions
//! with their own history; consensus terms; retirement.

use oracle::constants::{MIN_ROUND_RETENTION_SECS, OPEN_HORIZON_SECS};
use oracle::error::OracleError;
use oracle::events::{FeedStatsEpochStarted, RoundFinalized};
use oracle::state::*;

use crate::common::*;
use solana_signer::Signer;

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

    let next = aligned + CADENCE as i64;
    env.warp_to(next);
    assert_ok(env.try_open_round(feed, next + CADENCE as i64));

    let f = env.get::<Feed>(&feed);
    assert!(f.is_aligned(aligned) && !f.is_aligned(aligned + 1));
    assert_eq!(f.next_operating_window_after(next).unwrap(), next + CADENCE as i64);
    assert_eq!(f.next_operating_window_after(next - 1).unwrap(), next);
}

#[test]
fn a_missed_window_gets_a_round_that_has_already_failed() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(2);
    let expiry = OPEN_HORIZON_SECS as i64;

    // At the very second the window starts it is already missed.
    let w1 = T0 + 600;
    env.warp_to(w1);
    let round = env.open_round(feed, w1);
    let r = env.get::<Round>(&round);
    assert_eq!(r.outcome().unwrap(), Outcome::Failed { reason: FailReason::NotOpened });
    assert_eq!((r.settled_at, r.phase(env.now()).unwrap()), (w1, Phase::Failed));
    assert_eq!(r.next_window_start, w1 + CADENCE as i64);
    // Nobody can take part. For anything following the feed it is a failed window, so it counts in the hour's
    // failure rate.
    env.warp_to(r.commit_start);
    assert_err(env.try_commit(&vs[0], round, &Reading::ok(1, ROOT_A)), OracleError::NotCommitPhase);
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.rounds_opened, f.clean_rounds, f.failures), (1, 0, 1));
    assert_eq!(f.histogram[9], HourStats { samples: 0, failures: 1, sum: 0, sum_sq: 0 });

    // Up to a second before OPEN_HORIZON_SECS after the window starts; not at it.
    let w2 = T0 + 1_200;
    env.warp_to(w2 + expiry);
    assert_err(env.try_open_round(feed, w2), OracleError::WindowExpired);
    env.warp_to(w2 + expiry - 1);
    let opened = env.open_round(feed, w2);
    assert_eq!(env.get::<Round>(&opened).outcome().unwrap(), Outcome::Failed { reason: FailReason::NotOpened });

    // Closed after the retention it snapshotted (a later config change does not apply), and never created again.
    let admin = env.admin.insecure_clone();
    assert_ok(
        env.update_config(&admin, ConfigParams { round_retention_secs: 2 * PARAMS.round_retention_secs, ..PARAMS }),
    );
    env.warp_to(w1 + PARAMS.round_retention_secs as i64 - 1);
    assert_err(env.try_close_round(round), OracleError::RetentionNotOver);
    env.warp_to(w1 + PARAMS.round_retention_secs as i64);
    assert_ok(env.try_close_round(round));
    assert!(!env.exists(&round));
    assert_err(env.try_open_round(feed, w1), OracleError::WindowExpired);
}

#[test]
fn no_round_exists_for_a_window_before_the_feed() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    assert_eq!(env.get::<Feed>(&feed).registered_at, T0);
    assert_err(env.try_open_round(feed, T0 - CADENCE as i64), OracleError::WindowBeforeFeed);
    assert_err(env.try_open_round(feed, T0 - 365 * 86_400), OracleError::WindowBeforeFeed);
    // The window starting at registration is a missed window, not an earlier one.
    let opened = env.open_round(feed, T0);
    assert_eq!(env.get::<Round>(&opened).outcome().unwrap(), Outcome::Failed { reason: FailReason::NotOpened });
}

#[test]
fn rounds_open_at_most_max_open_lead_ahead() {
    let mut env = Env::new(PARAMS);
    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let lead = PARAMS.max_open_lead_secs as i64; // a multiple of the cadence
    assert_ok(env.try_open_round(feed, T0 + lead));
    assert_err(env.try_open_round(feed, T0 + lead + CADENCE as i64), OracleError::WindowTooFar);
    assert_err(env.try_open_round(feed, T0 + 365 * 86_400), OracleError::WindowTooFar);
}

#[test]
fn registration_validates_the_feed_and_its_tag() {
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    let spec = tokyo_spec_hash();
    assert_err(env.try_register_feed(&creator, "a", "a", spec, 0, 0), OracleError::InvalidCadence);
    assert_err(env.try_register_feed(&creator, "a", "a", spec, 600, 600), OracleError::InvalidCadence);
    assert_err(env.try_register_feed(&creator, "", "a", spec, 600, 0), OracleError::InvalidFeedName);
    for bad in ["", "123456789", "tok_yo", "tok yo", "tökyo"] {
        assert_err(env.try_register_feed(&creator, "a", bad, spec, 600, 0), OracleError::InvalidFeedTag);
    }
    assert_ok(env.try_register_feed(&creator, "jackson-hole", "JH-1", spec, 600, 300));
    assert_eq!(env.get::<Feed>(&feed_address("jackson-hole")).tag(), "JH-1");
    assert!(is_valid_tag("12345678") && is_valid_tag("a") && !is_valid_tag("a.b"));

    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.name.as_str(), f.tag()), ("tokyo-yasukuni", "tokyo"));
    assert_eq!((f.spec_hash, f.spec_version, f.bond), (spec, 1, PARAMS.feed_bond));
    assert_eq!((f.quorum, f.tolerance), (PARAMS.quorum, PARAMS.tolerance));
    assert_eq!(env.balance(&stake_vault_address(&env.mint)), 2 * PARAMS.feed_bond);
    // The name is the feed's identity.
    let other = env.funded();
    assert!(env.try_register_feed(&other, "tokyo-yasukuni", "t", spec, CADENCE, 0).is_err());
}

#[test]
fn an_unrewarded_feed_s_spec_is_its_creator_s_to_change() {
    let mut env = Env::new(PARAMS);
    let (feed, creator) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let admin = env.admin.insecure_clone();
    assert_ok(env.set_feed_rewarded(&admin, feed, false));
    assert_err(env.update_feed_spec(&admin, feed, [0x22; 32]), OracleError::NotCustodian);
    assert_ok(env.update_feed_spec(&creator, feed, [0x22; 32]));
    // Rewarded again: the creator can no longer change it, the config authority can.
    assert_ok(env.set_feed_rewarded(&admin, feed, true));
    assert_err(env.update_feed_spec(&creator, feed, [0x33; 32]), OracleError::NotCustodian);
    assert_ok(env.update_feed_spec(&admin, feed, [0x33; 32]));
    assert_eq!(env.get::<Feed>(&feed).spec_version, 3);
}

#[test]
fn a_spec_version_has_its_own_history() {
    let mut env = Env::new(PARAMS);
    let (feed, creator) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(2);
    let both: Vec<&TestVerifier> = vs.iter().collect();
    let reading = Reading::ok(35, ROOT_A);
    let ok = Some(reading);
    let v1 = tokyo_spec_hash();
    let v2 = [0x22; 32];

    let (_, outcome) = env.run_round(feed, T0 + 600, &both, &[ok, ok]);
    assert!(matches!(outcome, Outcome::Final { .. }));
    assert_eq!(env.get::<Feed>(&feed).clean_rounds, 1);

    // A round opened under v1 that settles after the switch to v2.
    let early = env.open_round(feed, T0 + 1_200);
    let stranger = env.funded();
    // The feed is rewarded: only the config authority may change its spec, not even its creator.
    let admin = env.admin.insecure_clone();
    assert_err(env.update_feed_spec(&stranger, feed, v2), OracleError::NotCustodian);
    assert_err(env.update_feed_spec(&creator, feed, v2), OracleError::NotCustodian);
    assert_err(env.update_feed_spec(&admin, feed, v1), OracleError::SpecUnchanged);
    let meta = assert_ok(env.update_feed_spec(&admin, feed, v2));
    assert_eq!(env.one::<FeedStatsEpochStarted>(&meta).stats_epoch, 2);
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.spec_hash, f.spec_version, f.stats_epoch), (v2, 2, 2));
    assert!(f.spec_uri.ends_with(&hex::encode(v2)));
    assert_eq!((f.clean_rounds, f.failures, f.histogram[9]), (0, 0, HourStats::default()));
    assert_eq!(f.rounds_opened, 2);

    let late = env.open_round(feed, T0 + 1_800);
    let (e, l) = (env.get::<Round>(&early), env.get::<Round>(&late));
    assert_eq!((e.spec_hash, e.spec_version, e.stats_epoch), (v1, 1, 1));
    assert_eq!((l.spec_hash, l.spec_version, l.stats_epoch), (v2, 2, 2));

    // The v1 round still settles, but the v2 history does not record it.
    env.warp_to(e.commit_start);
    for v in &vs {
        assert_ok(env.try_commit(v, early, &reading));
    }
    env.warp_to(e.commit_end);
    for v in &vs {
        assert_ok(env.try_reveal(v, early, &reading));
    }
    env.warp_to(e.reveal_end);
    let finalized = assert_ok(env.try_finalize(early, &both));
    assert!(!env.one::<RoundFinalized>(&finalized).recorded);
    assert!(matches!(env.get::<Round>(&early).outcome().unwrap(), Outcome::Final { .. }));
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.clean_rounds, f.histogram[9]), (0, HourStats::default()));

    // Moving the spec keeps its version; only the creator may, and the URI is validated.
    assert_err(env.set_feed_spec_uri(&stranger, feed, "https://elsewhere/x"), OracleError::NotFeedCreator);
    assert_err(env.set_feed_spec_uri(&creator, feed, ""), OracleError::InvalidSpecUri);
    assert_err(env.set_feed_spec_uri(&creator, feed, &"x".repeat(201)), OracleError::InvalidSpecUri);
    assert_ok(env.set_feed_spec_uri(&creator, feed, "https://elsewhere/x"));
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.spec_hash, f.spec_version, f.spec_uri.as_str()), (v2, 2, "https://elsewhere/x"));
}

#[test]
fn the_config_authority_sets_feed_terms_for_later_rounds() {
    let mut env = Env::new(PARAMS);
    let (feed, creator) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let admin = env.admin.insecure_clone();
    let before = env.open_round(feed, T0 + 600);
    let terms = Tolerance { abs: 5, bps: 250 };
    assert_err(env.update_feed_terms(&creator, feed, 3, terms), OracleError::NotConfigAuthority);
    assert_err(env.update_feed_terms(&admin, feed, 0, terms), OracleError::InvalidQuorum);
    assert_err(env.update_feed_terms(&admin, feed, 17, terms), OracleError::InvalidQuorum);
    assert_err(
        env.update_feed_terms(&admin, feed, 3, Tolerance { abs: 0, bps: 10_001 }),
        OracleError::InvalidTolerance,
    );
    assert_ok(env.update_feed_terms(&admin, feed, 3, terms));
    let after = env.open_round(feed, T0 + 1_200);
    let (b, a) = (env.get::<Round>(&before), env.get::<Round>(&after));
    assert_eq!((b.quorum, b.tolerance), (PARAMS.quorum, PARAMS.tolerance));
    assert_eq!((a.quorum, a.tolerance), (3, terms));
}

#[test]
fn retiring_a_feed_returns_the_bond_and_stops_new_rounds() {
    let mut env = Env::new(PARAMS);
    let (feed, creator) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let vs = env.verifiers(2);
    let open = env.open_round(feed, T0 + 600);
    let destination = env.token_account(&creator.pubkey(), 0);

    // The feed is rewarded: only the config authority retires it, not its creator; the bond still goes to the
    // creator.
    let stranger = env.funded();
    let admin = env.admin.insecure_clone();
    let elsewhere = env.token_account(&stranger.pubkey(), 0);
    assert_err(env.retire_feed(&stranger, feed, destination), OracleError::NotCustodian);
    assert_err(env.retire_feed(&creator, feed, destination), OracleError::NotCustodian);
    assert_anchor_err(env.retire_feed(&admin, feed, elsewhere), anchor_lang::error::ErrorCode::ConstraintTokenOwner);
    assert_ok(env.retire_feed(&admin, feed, destination));
    assert_eq!(env.balance(&destination), PARAMS.feed_bond);
    let f = env.get::<Feed>(&feed);
    assert_eq!((f.status, f.bond), (FeedStatus::Retired, 0));
    assert_err(env.retire_feed(&admin, feed, destination), OracleError::FeedNotActive);
    // Windows after retirement get rounds that have already failed, so consumers rolling forward find them.
    let after = env.open_round(feed, T0 + 1_200);
    assert_eq!(env.get::<Round>(&after).outcome().unwrap(), Outcome::Failed { reason: FailReason::NotOpened });
    // A retired feed is not failing: those windows are not recorded.
    assert_eq!(env.get::<Feed>(&feed).failures, 0);

    // A round opened before retirement still runs to the end.
    let deadlines = env.get::<Round>(&open);
    let ok = Reading::ok(35, ROOT_A);
    env.warp_to(deadlines.commit_start);
    for v in &vs {
        assert_ok(env.try_commit(v, open, &ok));
    }
    env.warp_to(deadlines.commit_end);
    for v in &vs {
        assert_ok(env.try_reveal(v, open, &ok));
    }
    env.warp_to(deadlines.reveal_end);
    assert_ok(env.try_finalize(open, &[&vs[0], &vs[1]]));
    assert!(matches!(env.get::<Round>(&open).outcome().unwrap(), Outcome::Final { .. }));
}

#[test]
fn an_unrewarded_feed_is_its_creator_s_to_retire() {
    let mut env = Env::new(PARAMS);
    let (feed, creator) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let destination = env.token_account(&creator.pubkey(), 0);
    let admin = env.admin.insecure_clone();
    assert_ok(env.set_feed_rewarded(&admin, feed, false));
    assert_err(env.retire_feed(&admin, feed, destination), OracleError::NotCustodian);
    assert_ok(env.retire_feed(&creator, feed, destination));
    assert_eq!((env.get::<Feed>(&feed).status, env.balance(&destination)), (FeedStatus::Retired, PARAMS.feed_bond));
}

#[test]
fn a_round_settled_before_its_window_is_kept_from_the_window_start() {
    // A retired feed's future window settles at once (NotOpened), before the window starts.
    let mut env = Env::new(PARAMS);
    let (feed, creator) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let destination = env.token_account(&creator.pubkey(), 0);
    let admin = env.admin.insecure_clone();
    assert_ok(env.retire_feed(&admin, feed, destination));
    let w = env.now() + PARAMS.max_open_lead_secs as i64;
    let w = w - w.rem_euclid(CADENCE as i64);
    let round = env.open_round(feed, w);
    let r = env.get::<Round>(&round);
    assert!(r.settled_at < w);
    assert_eq!(r.retained_until(), Some(w + PARAMS.round_retention_secs as i64));

    // Retention counted from settlement would end here; it counts from the window start instead.
    env.warp_to(r.settled_at + PARAMS.round_retention_secs as i64);
    assert!(env.now() - w < MIN_ROUND_RETENTION_SECS as i64);
    assert_err(env.try_close_round(round), OracleError::RetentionNotOver);
    env.warp_to(w + PARAMS.round_retention_secs as i64);
    assert_ok(env.try_close_round(round));
    // By then the window is past the creation horizon: it cannot be created again.
    assert_err(env.try_open_round(feed, w), OracleError::WindowExpired);
    assert_eq!(env.get::<Feed>(&feed).rounds_opened, 1);
}

#[test]
fn only_the_config_authority_marks_a_feed_rewarded() {
    let mut env = Env::new(PARAMS);
    let creator = env.funded();
    assert_ok(env.try_register_feed(&creator, "tokyo-yasukuni", "tokyo", tokyo_spec_hash(), CADENCE, 0));
    let feed = feed_address("tokyo-yasukuni");
    assert!(!env.get::<Feed>(&feed).rewarded);
    // The creator owns the feed, but not its access to the reward pool.
    assert_err(env.set_feed_rewarded(&creator, feed, true), OracleError::NotConfigAuthority);
    assert!(!env.get::<Feed>(&feed).rewarded);
    let admin = env.admin.insecure_clone();
    assert_ok(env.set_feed_rewarded(&admin, feed, true));
    assert!(env.get::<Feed>(&feed).rewarded);
    assert_err(env.set_feed_rewarded(&creator, feed, false), OracleError::NotConfigAuthority);
    assert_ok(env.set_feed_rewarded(&admin, feed, false));
    assert!(!env.get::<Feed>(&feed).rewarded);
}
