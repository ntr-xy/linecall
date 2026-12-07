//! The adapter in LiteSVM: open_market on oracle rounds, third-party trading through pm-AMM, sweep_fees.

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::{system_program, InstructionData, Space, ToAccountMetas};
use oracle::error::OracleError;
use oracle::schedule::ALL_HOURS;
use oracle::state::{reward_vault_address, treasury_address, FailReason, Feed, Outcome, Round};
use pm_amm::error::PmAmmError;
use pmamm::cost::open_cost_bound;
use pmamm::name::MAX_THRESHOLD;
use pmamm::{max_attempts, AdapterError, Market, MarketOpened, MarketStatus, COLLATERAL_MINT, MARKET_SEED};
use pmamm_tests::*;
use solana_account::Account;
use solana_signer::Signer;

#[test]
fn open_market_creates_a_pm_amm_market_the_pda_controls_and_the_opener_pays_for() {
    let mut env = Env::default();
    let args = env.open_args();
    let pm = PmAccounts::new(args.market_id);
    let keeper_before = env.lamports(&env.keeper.pubkey());
    let feed: Feed = env.account(&env.feed);
    let price = oracle::odds::FeedPricing::of(&feed).opening_price_bps(WINDOW_START, K);

    let meta = env.open_market(&args).unwrap();

    let market: pm_amm::accounts::Market = env.account(&pm.market);
    assert_eq!(market.authority, authority());
    assert_eq!(market.market_id, args.market_id);
    assert_eq!(market.collateral_mint, COLLATERAL_MINT);
    assert_eq!(market.end_ts, WINDOW_START);
    assert_eq!(market.initial_price_bps, price);
    let name = b"SHJ1 >45 at 14:20Z: cars, buses, trucks (or next window)";
    assert_eq!(&market.name[..name.len()], name);
    assert!(market.name[name.len()..].iter().all(|&b| b == 0));
    // Wallets show the outcome tokens' Metaplex names, cut to 32 bytes; the feed tag, K and window start survive.
    let token_names =
        [(pm.yes_metadata, "YES - SHJ1 >45 at 14:20Z: cars, "), (pm.no_metadata, "NO - SHJ1 >45 at 14:20Z: cars, b")];
    for (metadata, token_name) in token_names {
        let account = env.svm.get_account(&metadata).unwrap();
        assert_eq!(account.owner, METADATA_PROGRAM);
        assert!(account.data.windows(32).any(|w| w == token_name.as_bytes()), "{token_name:?} not in {metadata}");
    }

    let adapter_address = adapter_market(&pm.market);
    let adapter: Market = env.account(&adapter_address);
    assert_eq!(
        adapter,
        Market {
            pm_amm_market: pm.market,
            feed: args.feed,
            spec_hash: SPEC_HASH,
            threshold: K,
            window_start: WINDOW_START,
            attempts: 1,
            // Three hours of 10-minute windows.
            max_attempts: 18,
            status: MarketStatus::Unresolved,
            bump: Pubkey::find_program_address(&[MARKET_SEED, pm.market.as_ref()], &pmamm::ID).1,
        }
    );

    // The PDA paid for every account pm-AMM created, within the fronted bound, entirely with the opener's lamports.
    let [opened] = env.events::<MarketOpened>(&meta).try_into().unwrap();
    let created = [pm.market, pm.yes_mint, pm.no_mint, pm.vault, pm.yes_metadata, pm.no_metadata];
    assert_eq!(opened.rent_paid, created.iter().map(|a| env.lamports(a)).sum::<u64>());
    assert!(opened.rent_paid <= open_cost_bound(&env.rent()));
    assert_eq!(env.lamports(&authority()), 0);
    let adapter_rent = env.svm.minimum_balance_for_rent_exemption(8 + Market::INIT_SPACE);
    assert_eq!(keeper_before - env.lamports(&env.keeper.pubkey()), opened.rent_paid + adapter_rent + meta.fee);
    assert_eq!(
        (opened.market, opened.pm_amm_market, opened.market_id, opened.feed, opened.round),
        (adapter_address, pm.market, args.market_id, args.feed, args.round)
    );
    assert_eq!(
        (opened.window_start, opened.threshold, opened.max_attempts, opened.initial_price_bps),
        (WINDOW_START, K, 18, price)
    );
}

#[test]
fn third_party_trades_pay_the_creator_fee_into_the_pda_and_sweep_fees_moves_it_to_the_reward_vault() {
    let mut env = Env::default();
    let args = env.open_args();
    env.open_market(&args).unwrap();
    env.seed(args.market_id, 50 * USDC);
    let fee_account = env.ata(&authority(), &COLLATERAL_MINT);
    let dao_usdc = env.ata(&PROTOCOL_DAO, &COLLATERAL_MINT);
    let (trader, trader_usdc) = env.wallet(10 * USDC);

    env.buy_yes(args.market_id, &trader, 5 * USDC, Some(fee_account)).unwrap();

    // 2% of the USDC leg, split evenly between pm-AMM's DAO and the market creator (the PDA).
    assert_eq!(env.token_balance(&trader_usdc), 5 * USDC);
    assert_eq!(env.token_balance(&dao_usdc), 50_000);
    assert_eq!(env.token_balance(&fee_account), 50_000);

    let pool = reward_vault_address(&COLLATERAL_MINT);
    let meta = env.sweep_fees(fee_account, pool).unwrap();
    assert_eq!(env.token_balance(&fee_account), 0);
    assert_eq!(env.token_balance(&pool), 50_000);
    let [swept] = env.events::<pmamm::FeesSwept>(&meta).try_into().unwrap();
    assert_eq!((swept.fee_account, swept.destination, swept.amount), (fee_account, pool, 50_000));

    assert_fails(env.sweep_fees(fee_account, pool), &pmamm::ID, AdapterError::NothingToSweep.into());
}

#[test]
fn trades_cannot_route_the_creator_fee_away_from_the_pda() {
    let mut env = Env::default();
    let args = env.open_args();
    env.open_market(&args).unwrap();
    env.seed(args.market_id, 50 * USDC);
    let (trader, trader_usdc) = env.wallet(10 * USDC);
    let unauthorized = PmAmmError::Unauthorized.into();

    // The fee account must be the market authority's, and only the authority may omit it.
    let (_, elsewhere) = env.wallet(0);
    let elsewhere_result = env.buy_yes(args.market_id, &trader, 5 * USDC, Some(elsewhere));
    assert_fails(elsewhere_result, &pm_amm::ID, unauthorized);
    assert_fails(env.buy_yes(args.market_id, &trader, 5 * USDC, None), &pm_amm::ID, unauthorized);
    assert_eq!(env.token_balance(&trader_usdc), 10 * USDC);
}

#[test]
fn nobody_but_the_adapter_can_resolve_its_markets() {
    let mut env = Env::default();
    let args = env.open_args();
    env.open_market(&args).unwrap();
    env.clock_to(WINDOW_START + 1);
    let pm = PmAccounts::new(args.market_id);
    let keeper = env.keeper.insecure_clone();
    let ix = Instruction {
        program_id: pm_amm::ID,
        accounts: pm_amm::client::accounts::ResolveMarket { signer: keeper.pubkey(), market: pm.market }
            .to_account_metas(None),
        data: pm_amm::client::args::ResolveMarket { winning_side: pm_amm::types::Side::Yes }.data(),
    };
    assert_fails(env.send(&[ix], &[&keeper]), &pm_amm::ID, PmAmmError::Unauthorized.into());
}

#[test]
fn open_market_rejects_a_window_less_than_five_minutes_away() {
    let mut env = Env::default();
    let args = env.open_args();
    // Still accepting markets (before the window), but pm-AMM needs its end_ts more than 300 s ahead.
    env.clock_to(WINDOW_START - 300);
    assert_fails(env.open_market(&args), &pm_amm::ID, PmAmmError::InvalidDuration.into());
    env.clock_to(WINDOW_START - 301);
    env.open_market(&args).unwrap();
}

#[test]
fn open_market_rejects_a_round_that_is_no_longer_accepting_markets() {
    let mut env = Env::default();
    let args = env.open_args();
    let not_accepting = AdapterError::RoundNotAcceptingMarkets.into();
    // The window has started (Observing).
    env.clock_to(WINDOW_START);
    assert_fails(env.open_market(&args), &pmamm::ID, not_accepting);
    // Settled before its window (as a retired feed's rounds are).
    env.clock_to(NOW);
    let round = env.round;
    env.settle_round(&round, Outcome::Failed { reason: FailReason::NotOpened });
    assert_fails(env.open_market(&args), &pmamm::ID, not_accepting);
}

#[test]
fn open_market_rejects_a_feed_not_eligible_for_the_threshold() {
    let mut env = Env::default();
    // History decides "> 200" (no hour has seen more than 57).
    let decided = OpenArgs { threshold: 200, ..env.open_args() };
    assert_fails(env.open_market(&decided), &pmamm::ID, OracleError::IneligibleThreshold.into());
    // A feed without history.
    let fresh = env.register_feed("fresh", "FRSH", CADENCE, 0);
    let round = env.open_round(fresh, WINDOW_START);
    let args = OpenArgs { feed: fresh, round, ..env.open_args() };
    assert_fails(env.open_market(&args), &pmamm::ID, OracleError::IneligibleFeedHistory.into());
}

#[test]
fn open_market_rejects_a_threshold_whose_name_lead_would_not_survive_the_token_name_cut() {
    let mut env = Env::default();
    // Six-digit traffic: K = 100000 is eligible, but its name would lose the window start in wallets.
    let busy = env.feed_with_history("busy", "BUSY", CADENCE, 0, &[99_990, 100_020, 100_005, 99_995]);
    let round = env.open_round(busy, WINDOW_START);
    let args = OpenArgs { feed: busy, round, threshold: MAX_THRESHOLD + 1, ..env.open_args() };
    assert_fails(env.open_market(&args), &pmamm::ID, AdapterError::ThresholdTooLarge.into());
}

#[test]
fn open_market_requires_a_rewarded_feed() {
    let mut env = Env::default();
    let feed = env.feed;
    env.set_feed_rewarded(feed, false);
    assert_fails(env.open_market(&env.open_args()), &pmamm::ID, AdapterError::FeedNotRewarded.into());
}

#[test]
fn open_market_requires_a_cadence_of_six_to_thirty_six_windows_in_the_outage_horizon() {
    let mut env = Env::default();
    // (cadence, max_attempts, accepted): 3 h of windows must number MIN_ATTEMPTS..=MAX_ATTEMPTS.
    let cases = [(299, 37, false), (300, 36, true), (1_800, 6, true), (2_161, 5, false), (4 * 3_600, 1, false)];
    for (i, (cadence, attempts, accepted)) in cases.into_iter().enumerate() {
        assert_eq!(max_attempts(cadence), attempts);
        let name = format!("cadence-{cadence}");
        let offset = WINDOW_START.rem_euclid(cadence as i64) as u32;
        let feed = env.feed_with_history(&name, "CAD", cadence, offset, &HISTORY);
        let round = env.open_round(feed, WINDOW_START);
        let args = OpenArgs { market_id: 100 + i as u64, feed, round, ..env.open_args() };
        if accepted {
            env.open_market(&args).unwrap();
            assert_eq!(env.market(args.market_id).max_attempts, attempts);
        } else {
            assert_fails(env.open_market(&args), &pmamm::ID, AdapterError::CadenceOutOfRange.into());
        }
    }
}

#[test]
fn open_market_requires_the_round_to_be_of_the_feed_s_current_stats_epoch() {
    // The opening price comes from the feed's current-epoch history; the market's round must belong to that epoch.
    // New hours and a new spec each start one; the feed is given eligible history in each before a market is tried.
    let mut env = Env::default();
    let base = env.open_args();
    let open = |round, market_id| OpenArgs { market_id, round, ..base };
    let not_current = AdapterError::RoundEpochNotCurrent.into();

    // New hours (every hour but 03:00): the round opened before them is refused; one opened after them opens.
    env.set_feed_hours(base.feed, ALL_HOURS & !(1 << 3));
    env.record_history(base.feed, &HISTORY);
    assert_fails(env.open_market(&open(env.round, 7)), &pmamm::ID, not_current);
    let round = env.open_round(base.feed, WINDOW_START + 600);
    env.open_market(&open(round, 7)).unwrap();

    // A new spec: a round of the previous one is refused; one of the new spec opens.
    let previous_spec = env.open_round(base.feed, WINDOW_START + 1_200);
    env.update_feed_spec(base.feed, [8; 32]);
    env.record_history(base.feed, &HISTORY);
    assert_fails(env.open_market(&open(previous_spec, 8)), &pmamm::ID, not_current);
    let round = env.open_round(base.feed, WINDOW_START + 1_800);
    env.open_market(&open(round, 8)).unwrap();
}

#[test]
fn open_market_requires_the_feed_to_fail_rarely() {
    // The default feed has recorded 96 finalized rounds under its spec: 10 failures (9.4%) leave it eligible, 11
    // (10.3%) do not, wherever they happened.
    let with_failures = |failures: u64| {
        let mut env = Env::default();
        let mut feed: Feed = env.account(&env.feed);
        assert_eq!(feed.clean_rounds, 96);
        feed.failures = failures;
        let address = env.feed;
        env.put_oracle_account(&address, &feed);
        env
    };
    let mut env = with_failures(10);
    env.open_market(&env.open_args()).unwrap();
    let mut env = with_failures(11);
    assert_fails(env.open_market(&env.open_args()), &pmamm::ID, OracleError::IneligibleFailureRate.into());
}

#[test]
fn open_market_rejects_a_round_of_another_feed() {
    let mut env = Env::default();
    let other = env.feed_with_history("other", "OTHR", CADENCE, 0, &HISTORY);
    let round = env.open_round(other, WINDOW_START);
    let args = OpenArgs { round, ..env.open_args() };
    assert_fails(env.open_market(&args), &pmamm::ID, AdapterError::WrongRound.into());
}

#[test]
fn open_market_rejects_feed_and_round_accounts_the_oracle_does_not_own_or_did_not_create() {
    let mut env = Env::default();
    let args = env.open_args();
    // The oracle's own bytes, under another owner.
    for address in [env.feed, env.round] {
        let genuine = env.svm.get_account(&address).unwrap();
        env.svm.set_account(address, Account { owner: system_program::ID, ..genuine.clone() }).unwrap();
        assert_fails(env.open_market(&args), &pmamm::ID, ErrorCode::AccountOwnedByWrongProgram.into());
        env.svm.set_account(address, genuine).unwrap();
    }
    // A copy of the feed, owned by the oracle but not at the feed's address.
    let copy = Pubkey::new_unique();
    env.svm.set_account(copy, env.svm.get_account(&env.feed).unwrap()).unwrap();
    let args = OpenArgs { feed: copy, ..args };
    assert_fails(env.open_market(&args), &pmamm::ID, AdapterError::WrongFeed.into());
}

#[test]
fn open_market_checks_the_feed_and_round_addresses_with_their_stored_bumps() {
    let mut env = Env::default();
    let args = env.open_args();
    // The genuine accounts, each with its stored bump changed: neither gives its address any more.
    let (feed, round) = (env.feed, env.round);
    let genuine = env.svm.get_account(&feed).unwrap();
    let mut state: Feed = env.account(&feed);
    state.bump = state.bump.wrapping_sub(1);
    env.put_oracle_account(&feed, &state);
    assert_fails(env.open_market(&args), &pmamm::ID, AdapterError::WrongFeed.into());
    env.svm.set_account(feed, genuine).unwrap();

    let genuine = env.svm.get_account(&round).unwrap();
    let mut state: Round = env.account(&round);
    state.bump = state.bump.wrapping_sub(1);
    env.put_oracle_account(&round, &state);
    assert_fails(env.open_market(&args), &pmamm::ID, AdapterError::WrongRound.into());
    env.svm.set_account(round, genuine).unwrap();

    env.open_market(&args).unwrap();
}

#[test]
fn open_market_rejects_another_collateral_mint() {
    let mut env = Env::default();
    let mut ix = env.open_market_ix(&env.open_args());
    assert_eq!(ix.accounts[6].pubkey, COLLATERAL_MINT);
    ix.accounts[6].pubkey = Pubkey::new_unique();
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintAddress.into());
}

#[test]
fn open_market_rejects_a_metadata_program_other_than_metaplex() {
    let mut env = Env::default();
    let mut ix = env.open_market_ix(&env.open_args());
    assert_eq!(ix.accounts[12].pubkey, METADATA_PROGRAM);
    ix.accounts[12].pubkey = TOKEN_PROGRAM;
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintAddress.into());
}

#[test]
fn open_market_rejects_an_authority_that_is_not_the_pda() {
    let mut env = Env::default();
    let mut ix = env.open_market_ix(&env.open_args());
    ix.accounts[1].pubkey = Pubkey::new_unique();
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintSeeds.into());
}

#[test]
fn open_market_rejects_a_pm_amm_market_that_is_not_the_pda_of_market_id() {
    let mut env = Env::default();
    let args = env.open_args();
    let mut ix = env.open_market_ix(&args);
    let other = PmAccounts::new(args.market_id + 1).market;
    ix.accounts[4].pubkey = adapter_market(&other);
    ix.accounts[5].pubkey = other;
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pm_amm::ID, ErrorCode::ConstraintSeeds.into());
}

#[test]
fn open_market_rejects_a_market_id_already_used() {
    let mut env = Env::default();
    env.open_market(&env.open_args()).unwrap();
    // System program: "account already in use", at the adapter Market (created before the CPI).
    assert_fails(env.open_market(&env.open_args()), &system_program::ID, 0);
}

#[test]
fn open_market_needs_no_standing_float_and_leaves_any_pda_balance_as_it_was() {
    let mut env = Env::default();
    assert!(env.svm.get_account(&authority()).is_none());
    env.open_market(&env.open_args()).unwrap();
    assert_eq!(env.lamports(&authority()), 0);

    // Lamports someone sent the PDA are neither spent nor taken by the next open.
    env.svm.airdrop(&authority(), 2_000_000_000).unwrap();
    env.open_market(&OpenArgs { market_id: 8, ..env.open_args() }).unwrap();
    assert_eq!(env.lamports(&authority()), 2_000_000_000);
}

#[test]
fn open_market_fails_when_the_opener_cannot_front_the_cost_bound() {
    let mut env = Env::default();
    let bound = open_cost_bound(&env.rent());
    let keeper = env.keeper.pubkey();
    env.svm.set_account(keeper, Account { lamports: bound / 2, ..Account::default() }).unwrap();
    // System program: insufficient lamports, on the transfer that fronts the bound to the PDA.
    assert_fails(env.open_market(&env.open_args()), &system_program::ID, 1);
}

#[test]
fn sweep_fees_rejects_accounts_that_are_not_pda_collateral_or_the_reward_vault() {
    let mut env = Env::default();
    let args = env.open_args();
    env.open_market(&args).unwrap();
    env.seed(args.market_id, 50 * USDC);
    let fee_account = env.ata(&authority(), &COLLATERAL_MINT);
    let (trader, trader_usdc) = env.wallet(10 * USDC);
    env.buy_yes(args.market_id, &trader, 5 * USDC, Some(fee_account)).unwrap();
    let pool = reward_vault_address(&COLLATERAL_MINT);
    let pm = PmAccounts::new(args.market_id);

    // Not the PDA's.
    assert_fails(env.sweep_fees(trader_usdc, pool), &pmamm::ID, ErrorCode::ConstraintTokenOwner.into());
    // The PDA's, but not collateral.
    let pda_yes = env.ata(&authority(), &pm.yes_mint);
    assert_fails(env.sweep_fees(pda_yes, pool), &pmamm::ID, ErrorCode::ConstraintTokenMint.into());
    // A destination other than the oracle's reward vault: any collateral account, or another oracle vault.
    let not_pool = AdapterError::NotRewardVault.into();
    let elsewhere = env.ata(&Pubkey::new_unique(), &COLLATERAL_MINT);
    assert_fails(env.sweep_fees(fee_account, elsewhere), &pmamm::ID, not_pool);
    assert_fails(env.sweep_fees(fee_account, treasury_address(&COLLATERAL_MINT)), &pmamm::ID, not_pool);
    assert_eq!(env.token_balance(&fee_account), 50_000);
}

/// Logs are cut at the runtime's byte limit, so whatever a transaction logs first can push a program's log events out
/// of them. The adapter's events travel in inner instructions, which are not cut.
#[test]
fn log_padding_before_open_market_does_not_lose_market_opened() {
    let mut env = Env::default();
    let args = env.open_args();
    // SPL Memo, which LiteSVM loads: 36 memos log about 9 kB of the 10 kB limit, and pm-AMM and Metaplex the rest.
    // With open_market's own 21 inner instructions the transaction stays within the 64-instruction trace.
    let memo = anchor_lang::pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
    let mut ixs: Vec<Instruction> =
        (0..36).map(|_| Instruction { program_id: memo, accounts: vec![], data: b"padding".to_vec() }).collect();
    ixs.push(env.open_market_ix(&args));
    let keeper = env.keeper.insecure_clone();

    let meta = env.send(&ixs, &[&keeper]).unwrap();
    // Cut before open_market finished, so before anything it could have logged last.
    let cut = meta.logs.iter().position(|l| l == "Log truncated").expect("the logs were cut");
    let finished = format!("Program {} success", pmamm::ID);
    assert!(!meta.logs[..cut].contains(&finished), "cut before open_market finished");
    let [opened] = env.events::<MarketOpened>(&meta).try_into().unwrap();
    let market = adapter_market(&PmAccounts::new(args.market_id).market);
    assert_eq!(
        (opened.market, opened.market_id, opened.round, opened.window_start, opened.threshold),
        (market, args.market_id, args.round, WINDOW_START, K)
    );
}

/// `Env::events` reads successful transactions only: given a failed one, even one whose inner instructions hold an
/// event, it panics rather than return what never took effect.
#[test]
#[should_panic(expected = "events of a failed transaction")]
fn env_events_refuses_a_failed_transaction() {
    let mut env = Env::default();
    let args = env.open_args();
    let keeper = env.keeper.insecure_clone();
    // The second open_market of the same id fails the transaction after the first emitted MarketOpened.
    let ix = env.open_market_ix(&args);
    let failed = env.send(&[ix.clone(), ix], &[&keeper]).unwrap_err();
    assert_eq!(inner_events::<MarketOpened>(env.account_keys(&failed.meta), &failed.meta).len(), 1);
    env.events::<MarketOpened>(&failed.meta);
}
