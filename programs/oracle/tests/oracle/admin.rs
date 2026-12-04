//! Config: created only by the program's upgrade authority, changed only by the config authority, validated.

use oracle::error::OracleError;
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
    assert_eq!(env.get::<RewardPool>(&pool_address()).total_shares, 0);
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
