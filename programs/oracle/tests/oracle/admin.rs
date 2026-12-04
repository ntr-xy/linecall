//! Config: created only by the program's upgrade authority, changed only by the config authority, validated.

use oracle::constants::MIN_ROUND_RETENTION_SECS;
use oracle::error::OracleError;
use oracle::events::{AuthorityChanged, AuthorityProposed};
use oracle::state::*;
use solana_signer::Signer;

use crate::common::*;

#[test]
fn only_the_upgrade_authority_creates_the_config() {
    let mut env = Env::bare();
    let stranger = env.funded();
    assert_err(env.init_config(&stranger, PARAMS), OracleError::NotUpgradeAuthority);
    let admin = env.admin.insecure_clone();
    assert_err(env.init_config(&admin, ConfigParams { quorum: 0, ..PARAMS }), OracleError::InvalidQuorum);
    assert_ok(env.init_config(&admin, PARAMS));

    let config = env.get::<Config>(&config_address());
    assert_eq!((config.authority, config.mint, config.params), (admin.pubkey(), env.mint, PARAMS));
    assert_eq!(env.balance(&stake_vault_address(&env.mint)), 0);
    assert_eq!(env.balance(&reward_vault_address(&env.mint)), 0);
    assert_eq!(env.get::<RewardPool>(&pool_address()).allocated, 0);
    assert_eq!(env.balance(&treasury_address(&env.mint)), 0);
    // Once.
    assert!(env.init_config(&admin, PARAMS).is_err());
}

#[test]
fn config_updates_are_validated_and_apply_to_new_rounds() {
    let mut env = Env::new(PARAMS);
    let admin = env.admin.insecure_clone();
    let stranger = env.funded();
    assert_err(env.update_config(&stranger, PARAMS), OracleError::NotConfigAuthority);
    let bad = [
        (ConfigParams { quorum: 0, ..PARAMS }, OracleError::InvalidQuorum),
        (ConfigParams { quorum: 17, ..PARAMS }, OracleError::InvalidQuorum),
        (ConfigParams { tolerance: Tolerance { abs: 0, bps: 10_001 }, ..PARAMS }, OracleError::InvalidTolerance),
        (
            ConfigParams { phases: PhaseDurations { observe_secs: 0, ..PARAMS.phases }, ..PARAMS },
            OracleError::InvalidPhaseDurations,
        ),
        (ConfigParams { min_stake: 0, ..PARAMS }, OracleError::InvalidMinStake),
        (ConfigParams { max_open_lead_secs: 0, ..PARAMS }, OracleError::InvalidOpenLead),
        (ConfigParams { slash_amount: PARAMS.min_stake + 1, ..PARAMS }, OracleError::InvalidSlashAmount),
        (ConfigParams { round_retention_secs: MIN_ROUND_RETENTION_SECS - 1, ..PARAMS }, OracleError::InvalidRetention),
        (ConfigParams { allocation_bps: 0, ..PARAMS }, OracleError::InvalidAllocation),
        (ConfigParams { allocation_bps: 10_001, ..PARAMS }, OracleError::InvalidAllocation),
    ];
    for (params, error) in bad {
        assert_err(env.update_config(&admin, params), error);
    }

    let (feed, _) = env.feed("tokyo-yasukuni", CADENCE, 0);
    let before = env.open_round(feed, T0 + 600);
    let slower = ConfigParams { phases: PhaseDurations { observe_secs: 600, ..PARAMS.phases }, ..PARAMS };
    assert_ok(env.update_config(&admin, slower));
    assert_eq!(env.get::<Config>(&config_address()).params, slower);
    let after = env.open_round(feed, T0 + 1_200);
    assert_eq!(env.get::<Round>(&before).commit_start, T0 + 600 + 180);
    assert_eq!(env.get::<Round>(&after).commit_start, T0 + 1_200 + 600);
}

#[test]
fn the_config_authority_hands_over_in_two_steps() {
    let mut env = Env::new(PARAMS);
    let admin = env.admin.insecure_clone();
    let successor = env.funded();
    let stranger = env.funded();
    assert_err(env.propose_authority(&stranger, Some(stranger.pubkey())), OracleError::NotConfigAuthority);
    assert_err(env.accept_authority(&successor), OracleError::NotPendingAuthority);
    let proposed = assert_ok(env.propose_authority(&admin, Some(successor.pubkey())));
    let event = env.one::<AuthorityProposed>(&proposed);
    assert_eq!((event.authority, event.proposed), (admin.pubkey(), Some(successor.pubkey())));
    assert_eq!(env.get::<Config>(&config_address()).pending_authority, Some(successor.pubkey()));
    // Proposing changes nothing yet; only the proposed key can accept.
    assert_ok(env.update_config(&admin, PARAMS));
    assert_err(env.accept_authority(&stranger), OracleError::NotPendingAuthority);
    let accepted = assert_ok(env.accept_authority(&successor));
    let event = env.one::<AuthorityChanged>(&accepted);
    assert_eq!((event.previous, event.authority), (admin.pubkey(), successor.pubkey()));
    let config = env.get::<Config>(&config_address());
    assert_eq!((config.authority, config.pending_authority), (successor.pubkey(), None));
    assert_err(env.update_config(&admin, PARAMS), OracleError::NotConfigAuthority);
    assert_ok(env.update_config(&successor, PARAMS));
    // A proposal can be withdrawn.
    assert_ok(env.propose_authority(&successor, Some(stranger.pubkey())));
    assert_ok(env.propose_authority(&successor, None));
    assert_err(env.accept_authority(&stranger), OracleError::NotPendingAuthority);
}
