//! The adapter in LiteSVM: open_market, third-party trading through pm-AMM, sweep_fees.

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::{system_program, InstructionData, Space, ToAccountMetas};
use pm_amm::error::PmAmmError;
use pmamm::cost::open_cost_bound;
use pmamm::name::MAX_THRESHOLD;
use pmamm::{AdapterError, Market, MarketOpened, MarketStatus, COLLATERAL_MINT, MARKET_SEED, MAX_ATTEMPTS};
use pmamm_tests::*;
use solana_account::Account;
use solana_signer::Signer;
use spl_associated_token_account_interface::address::get_associated_token_address;

#[test]
fn open_market_creates_a_pm_amm_market_the_pda_controls_and_the_opener_pays_for() {
    let mut env = Env::default();
    let args = OpenArgs::default();
    let pm = PmAccounts::new(args.market_id);
    let keeper_before = env.lamports(&env.keeper.pubkey());

    let meta = env.open_market(&args).unwrap();

    let market: pm_amm::accounts::Market = env.account(&pm.market);
    assert_eq!(market.authority, authority());
    assert_eq!(market.market_id, args.market_id);
    assert_eq!(market.collateral_mint, COLLATERAL_MINT);
    assert_eq!(market.end_ts, WINDOW_START);
    assert_eq!(market.initial_price_bps, args.initial_price_bps);
    let name = b"SHJ1 >35 at 14:20Z: cars, buses, trucks (or next window)";
    assert_eq!(&market.name[..name.len()], name);
    assert!(market.name[name.len()..].iter().all(|&b| b == 0));
    // Wallets show the outcome tokens' Metaplex names, cut to 32 bytes; the feed tag, K and window start survive.
    let token_names =
        [(pm.yes_metadata, "YES - SHJ1 >35 at 14:20Z: cars, "), (pm.no_metadata, "NO - SHJ1 >35 at 14:20Z: cars, b")];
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
            threshold: args.threshold,
            round: args.round,
            window_start: WINDOW_START,
            attempts: 1,
            max_attempts: MAX_ATTEMPTS,
            status: MarketStatus::Unresolved,
            bump: Pubkey::find_program_address(&[MARKET_SEED, pm.market.as_ref()], &pmamm::ID).1,
        }
    );

    // The PDA paid for every account pm-AMM created, within the fronted bound, entirely with the opener's lamports.
    let [opened] = events::<MarketOpened>(&meta).try_into().unwrap();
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
        (WINDOW_START, args.threshold, MAX_ATTEMPTS, args.initial_price_bps)
    );
}

#[test]
fn third_party_trades_pay_the_creator_fee_into_the_pda_and_sweep_fees_moves_it_to_the_pool() {
    let mut env = Env::default();
    let args = OpenArgs::default();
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

    let pool = env.ata(&Pubkey::new_unique(), &COLLATERAL_MINT);
    let meta = env.sweep_fees(fee_account, pool).unwrap();
    assert_eq!(env.token_balance(&fee_account), 0);
    assert_eq!(env.token_balance(&pool), 50_000);
    let [swept] = events::<pmamm::FeesSwept>(&meta).try_into().unwrap();
    assert_eq!((swept.fee_account, swept.destination, swept.amount), (fee_account, pool, 50_000));

    assert_fails(env.sweep_fees(fee_account, pool), &pmamm::ID, AdapterError::NothingToSweep.into());
}

#[test]
fn trades_cannot_route_the_creator_fee_away_from_the_pda() {
    let mut env = Env::default();
    let args = OpenArgs::default();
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
    let args = OpenArgs::default();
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
    let args = OpenArgs { window_start: NOW + 300, ..OpenArgs::default() };
    assert_fails(env.open_market(&args), &pm_amm::ID, PmAmmError::InvalidDuration.into());
    env.open_market(&OpenArgs { window_start: NOW + 301, ..args }).unwrap();
}

#[test]
fn open_market_rejects_an_opening_price_pm_amm_does_not_accept() {
    let mut env = Env::default();
    let args = OpenArgs { initial_price_bps: 99, ..OpenArgs::default() };
    assert_fails(env.open_market(&args), &pm_amm::ID, PmAmmError::InvalidPrice.into());
}

#[test]
fn open_market_rejects_a_name_whose_lead_would_not_survive_the_token_name_cut() {
    let mut env = Env::default();
    let long_tag = OpenArgs { feed_tag: "ABCDEFGHI".into(), ..OpenArgs::default() };
    assert_fails(env.open_market(&long_tag), &pmamm::ID, AdapterError::InvalidFeedTag.into());
    let big_k = OpenArgs { threshold: MAX_THRESHOLD + 1, ..OpenArgs::default() };
    assert_fails(env.open_market(&big_k), &pmamm::ID, AdapterError::ThresholdTooLarge.into());
}

#[test]
fn open_market_rejects_another_collateral_mint() {
    let mut env = Env::default();
    let mut ix = env.open_market_ix(&OpenArgs::default());
    ix.accounts[4].pubkey = Pubkey::new_unique();
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintAddress.into());
}

#[test]
fn open_market_rejects_a_metadata_program_other_than_metaplex() {
    let mut env = Env::default();
    let mut ix = env.open_market_ix(&OpenArgs::default());
    assert_eq!(ix.accounts[10].pubkey, METADATA_PROGRAM);
    ix.accounts[10].pubkey = TOKEN_PROGRAM;
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintAddress.into());
}

#[test]
fn open_market_rejects_an_authority_that_is_not_the_pda() {
    let mut env = Env::default();
    let mut ix = env.open_market_ix(&OpenArgs::default());
    ix.accounts[1].pubkey = Pubkey::new_unique();
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintSeeds.into());
}

#[test]
fn open_market_rejects_a_pm_amm_market_that_is_not_the_pda_of_market_id() {
    let mut env = Env::default();
    let args = OpenArgs::default();
    let mut ix = env.open_market_ix(&args);
    let other = PmAccounts::new(args.market_id + 1).market;
    ix.accounts[2].pubkey = adapter_market(&other);
    ix.accounts[3].pubkey = other;
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pm_amm::ID, ErrorCode::ConstraintSeeds.into());
}

#[test]
fn open_market_rejects_a_market_id_already_used() {
    let mut env = Env::default();
    env.open_market(&OpenArgs::default()).unwrap();
    // System program: "account already in use", at the adapter Market (created before the CPI).
    assert_fails(env.open_market(&OpenArgs::default()), &system_program::ID, 0);
}

#[test]
fn open_market_needs_no_standing_float_and_leaves_any_pda_balance_as_it_was() {
    let mut env = Env::default();
    assert!(env.svm.get_account(&authority()).is_none());
    env.open_market(&OpenArgs::default()).unwrap();
    assert_eq!(env.lamports(&authority()), 0);

    // Lamports someone sent the PDA are neither spent nor taken by the next open.
    env.svm.airdrop(&authority(), 2_000_000_000).unwrap();
    env.open_market(&OpenArgs { market_id: 8, ..OpenArgs::default() }).unwrap();
    assert_eq!(env.lamports(&authority()), 2_000_000_000);
}

#[test]
fn open_market_fails_when_the_opener_cannot_front_the_cost_bound() {
    let mut env = Env::default();
    let bound = open_cost_bound(&env.rent());
    let keeper = env.keeper.pubkey();
    env.svm.set_account(keeper, Account { lamports: bound / 2, ..Account::default() }).unwrap();
    // System program: insufficient lamports, on the transfer that fronts the bound to the PDA.
    assert_fails(env.open_market(&OpenArgs::default()), &system_program::ID, 1);
}

#[test]
fn sweep_fees_rejects_accounts_that_are_not_pda_collateral_or_pool_collateral() {
    let mut env = Env::default();
    let args = OpenArgs::default();
    env.open_market(&args).unwrap();
    env.seed(args.market_id, 50 * USDC);
    let fee_account = env.ata(&authority(), &COLLATERAL_MINT);
    let (trader, trader_usdc) = env.wallet(10 * USDC);
    env.buy_yes(args.market_id, &trader, 5 * USDC, Some(fee_account)).unwrap();
    let pool = env.ata(&Pubkey::new_unique(), &COLLATERAL_MINT);
    let pm = PmAccounts::new(args.market_id);

    // Not the PDA's.
    assert_fails(env.sweep_fees(trader_usdc, pool), &pmamm::ID, ErrorCode::ConstraintTokenOwner.into());
    // The PDA's, but not collateral.
    let pda_yes = env.ata(&authority(), &pm.yes_mint);
    assert_fails(env.sweep_fees(pda_yes, pool), &pmamm::ID, ErrorCode::ConstraintTokenMint.into());
    // A destination that is not collateral.
    let trader_yes = get_associated_token_address(&trader.pubkey(), &pm.yes_mint);
    assert_fails(env.sweep_fees(fee_account, trader_yes), &pmamm::ID, ErrorCode::ConstraintTokenMint.into());
    assert_eq!(env.token_balance(&fee_account), 50_000);
}
