//! The adapter in LiteSVM against the pm-AMM and Metaplex Token Metadata binaries dumped from devnet
//! (`fixtures/programs.json`, fetched by `bun scripts/fetch-programs.ts`) and this program's SBF build
//! (`scripts/build-sbf.sh pmamm`).

// `anchor idl build` compiles test targets with `idl-build`, under which declare_program! omits pm-AMM's error enum.
#![cfg(not(feature = "idl-build"))]
// Helpers pass LiteSVM's own `TransactionResult` through.
#![allow(clippy::result_large_err)]

use std::path::Path;

use anchor_lang::error::ErrorCode;
use anchor_lang::prelude::{Clock, Pubkey};
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::{system_program, AccountDeserialize, Discriminator, InstructionData, ToAccountMetas};
use anchor_lang::{AnchorDeserialize, Space};
use base64::Engine;
use litesvm::types::{TransactionMetadata, TransactionResult};
use litesvm::LiteSVM;
use pmamm::pm_amm::{self, error::PmAmmError, types::SwapDirection};
use pmamm::{
    AdapterError, Market, MarketOpened, MarketStatus, AUTHORITY_SEED, COLLATERAL_MINT, MARKET_SEED, MAX_ATTEMPTS,
};
use solana_account::Account;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_keypair::Keypair;
use solana_program_option::COption;
use solana_program_pack::Pack;
use solana_signer::Signer;
use solana_transaction::Transaction;
use spl_associated_token_account_interface::address::get_associated_token_address;
use spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent;

const TOKEN_PROGRAM: Pubkey = anchor_spl::token::ID;
const METADATA_PROGRAM: Pubkey = anchor_lang::pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
/// pm-AMM's fee recipient (`swap::PROTOCOL_DAO`); `swap` requires the DAO's collateral account.
const PROTOCOL_DAO: Pubkey = anchor_lang::pubkey!("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

/// 2026-12-05T14:10:00Z; the round's window starts ten minutes later.
const NOW: i64 = 1_796_479_800;
const WINDOW_START: i64 = NOW + 600;
const USDC: u64 = 1_000_000;
const AUTHORITY_FLOAT: u64 = 1_000_000_000;

fn load(rel: &str, hint: &str) -> Vec<u8> {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join(rel);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e} ({hint})", path.display()))
}

fn authority() -> Pubkey {
    Pubkey::find_program_address(&[AUTHORITY_SEED], &pmamm::ID).0
}

/// The accounts pm-AMM derives for one market id.
struct PmAccounts {
    market: Pubkey,
    yes_mint: Pubkey,
    no_mint: Pubkey,
    vault: Pubkey,
    yes_metadata: Pubkey,
    no_metadata: Pubkey,
}

impl PmAccounts {
    fn new(market_id: u64) -> Self {
        let pda = |seeds: &[&[u8]]| Pubkey::find_program_address(seeds, &pm_amm::ID).0;
        let market = pda(&[b"market", &market_id.to_le_bytes()]);
        let yes_mint = pda(&[b"yes_mint", market.as_ref()]);
        let no_mint = pda(&[b"no_mint", market.as_ref()]);
        let metadata = |mint: &Pubkey| {
            Pubkey::find_program_address(&[b"metadata", METADATA_PROGRAM.as_ref(), mint.as_ref()], &METADATA_PROGRAM).0
        };
        Self {
            market,
            yes_mint,
            no_mint,
            vault: pda(&[b"vault", market.as_ref()]),
            yes_metadata: metadata(&yes_mint),
            no_metadata: metadata(&no_mint),
        }
    }
}

struct OpenArgs {
    market_id: u64,
    round: Pubkey,
    feed: Pubkey,
    window_start: i64,
    threshold: u64,
    initial_price_bps: u16,
}

impl Default for OpenArgs {
    fn default() -> Self {
        Self {
            market_id: 7,
            round: Pubkey::new_unique(),
            feed: Pubkey::new_unique(),
            window_start: WINDOW_START,
            threshold: 35,
            initial_price_bps: 4_000,
        }
    }
}

struct Env {
    svm: LiteSVM,
    /// Keeper: opens markets and seeds liquidity.
    keeper: Keypair,
    usdc_authority: Keypair,
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(pmamm::ID, &load("target/deploy/pmamm.so", "build it with scripts/build-sbf.sh pmamm"))
            .unwrap();
        let fetch = "fetch it with bun scripts/fetch-programs.ts";
        svm.add_program(pm_amm::ID, &load("fixtures/programs/pm_amm.so", fetch)).unwrap();
        svm.add_program(METADATA_PROGRAM, &load("fixtures/programs/mpl_token_metadata.so", fetch)).unwrap();

        let mut clock: Clock = svm.get_sysvar();
        clock.unix_timestamp = NOW;
        svm.set_sysvar(&clock);

        let usdc_authority = Keypair::new();
        let mut mint = vec![0; spl_token_interface::state::Mint::LEN];
        spl_token_interface::state::Mint {
            mint_authority: COption::Some(usdc_authority.pubkey()),
            supply: 0,
            decimals: 6,
            is_initialized: true,
            freeze_authority: COption::None,
        }
        .pack_into_slice(&mut mint);
        let lamports = svm.minimum_balance_for_rent_exemption(mint.len());
        svm.set_account(
            COLLATERAL_MINT,
            Account { lamports, data: mint, owner: TOKEN_PROGRAM, executable: false, rent_epoch: 0 },
        )
        .unwrap();

        let keeper = Keypair::new();
        svm.airdrop(&keeper.pubkey(), 10_000_000_000).unwrap();
        svm.airdrop(&authority(), AUTHORITY_FLOAT).unwrap();
        Self { svm, keeper, usdc_authority }
    }

    fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        let mut all = vec![ComputeBudgetInstruction::set_compute_unit_limit(1_400_000)];
        all.extend_from_slice(ixs);
        let tx =
            Transaction::new_signed_with_payer(&all, Some(&signers[0].pubkey()), signers, self.svm.latest_blockhash());
        let result = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        result
    }

    fn lamports(&self, address: &Pubkey) -> u64 {
        self.svm.get_account(address).map_or(0, |a| a.lamports)
    }

    fn token_balance(&self, address: &Pubkey) -> u64 {
        let account = self.svm.get_account(address).expect("token account exists");
        spl_token_interface::state::Account::unpack(&account.data).unwrap().amount
    }

    fn account<T: AccountDeserialize>(&self, address: &Pubkey) -> T {
        T::try_deserialize(&mut self.svm.get_account(address).expect("account exists").data.as_slice()).unwrap()
    }

    fn clock_to(&mut self, unix_timestamp: i64) {
        let mut clock: Clock = self.svm.get_sysvar();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar(&clock);
    }

    /// `owner`'s associated token account for `mint`, created if missing; `owner` may be off-curve (the PDA).
    fn ata(&mut self, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
        let keeper = self.keeper.insecure_clone();
        let ix = create_associated_token_account_idempotent(&keeper.pubkey(), owner, mint, &TOKEN_PROGRAM);
        self.send(&[ix], &[&keeper]).unwrap();
        get_associated_token_address(owner, mint)
    }

    fn mint_usdc(&mut self, to: &Pubkey, amount: u64) {
        let (keeper, minter) = (self.keeper.insecure_clone(), self.usdc_authority.insecure_clone());
        let ix = spl_token_interface::instruction::mint_to(
            &TOKEN_PROGRAM,
            &COLLATERAL_MINT,
            to,
            &minter.pubkey(),
            &[],
            amount,
        )
        .unwrap();
        self.send(&[ix], &[&keeper, &minter]).unwrap();
    }

    /// A funded wallet with `usdc` of collateral in its associated token account.
    fn wallet(&mut self, usdc: u64) -> (Keypair, Pubkey) {
        let wallet = Keypair::new();
        self.svm.airdrop(&wallet.pubkey(), 1_000_000_000).unwrap();
        let account = self.ata(&wallet.pubkey(), &COLLATERAL_MINT);
        self.mint_usdc(&account, usdc);
        (wallet, account)
    }

    fn open_market_ix(&self, args: &OpenArgs) -> Instruction {
        let pm = PmAccounts::new(args.market_id);
        Instruction {
            program_id: pmamm::ID,
            accounts: pmamm::accounts::OpenMarket {
                payer: self.keeper.pubkey(),
                authority: authority(),
                market: Pubkey::find_program_address(&[MARKET_SEED, pm.market.as_ref()], &pmamm::ID).0,
                pm_amm_market: pm.market,
                collateral_mint: COLLATERAL_MINT,
                yes_mint: pm.yes_mint,
                no_mint: pm.no_mint,
                vault: pm.vault,
                yes_metadata: pm.yes_metadata,
                no_metadata: pm.no_metadata,
                token_metadata_program: METADATA_PROGRAM,
                pm_amm_program: pm_amm::ID,
                system_program: system_program::ID,
                token_program: TOKEN_PROGRAM,
                rent: <anchor_lang::prelude::Rent as anchor_lang::solana_program::sysvar::SysvarId>::id(),
            }
            .to_account_metas(None),
            data: pmamm::instruction::OpenMarket {
                market_id: args.market_id,
                round: args.round,
                feed: args.feed,
                window_start: args.window_start,
                threshold: args.threshold,
                initial_price_bps: args.initial_price_bps,
            }
            .data(),
        }
    }

    fn open_market(&mut self, args: &OpenArgs) -> TransactionResult {
        let ix = self.open_market_ix(args);
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &[&keeper])
    }

    /// The keeper seeds liquidity with an ordinary pm-AMM deposit (not through the adapter).
    fn seed(&mut self, market_id: u64, usdc: u64) {
        let pm = PmAccounts::new(market_id);
        let keeper = self.keeper.insecure_clone();
        let keeper_usdc = self.ata(&keeper.pubkey(), &COLLATERAL_MINT);
        self.mint_usdc(&keeper_usdc, usdc);
        let ix = Instruction {
            program_id: pm_amm::ID,
            accounts: pm_amm::client::accounts::DepositLiquidity {
                signer: keeper.pubkey(),
                market: pm.market,
                collateral_mint: COLLATERAL_MINT,
                vault: pm.vault,
                user_collateral: keeper_usdc,
                lp_position: Pubkey::find_program_address(
                    &[b"lp", pm.market.as_ref(), keeper.pubkey().as_ref()],
                    &pm_amm::ID,
                )
                .0,
                system_program: system_program::ID,
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
            data: pm_amm::client::args::DepositLiquidity { amount: usdc }.data(),
        };
        self.send(&[ix], &[&keeper]).unwrap();
    }

    /// `trader` buys YES with `usdc`, passing `creator_usdc` as the creator-fee account (as every client must).
    fn buy_yes(
        &mut self,
        market_id: u64,
        trader: &Keypair,
        usdc: u64,
        creator_usdc: Option<Pubkey>,
    ) -> TransactionResult {
        let pm = PmAccounts::new(market_id);
        let user_collateral = get_associated_token_address(&trader.pubkey(), &COLLATERAL_MINT);
        let user_yes = self.ata(&trader.pubkey(), &pm.yes_mint);
        let user_no = self.ata(&trader.pubkey(), &pm.no_mint);
        let dao_usdc = self.ata(&PROTOCOL_DAO, &COLLATERAL_MINT);
        let ix = Instruction {
            program_id: pm_amm::ID,
            accounts: pm_amm::client::accounts::Swap {
                signer: trader.pubkey(),
                market: pm.market,
                collateral_mint: COLLATERAL_MINT,
                yes_mint: pm.yes_mint,
                no_mint: pm.no_mint,
                vault: pm.vault,
                user_collateral,
                user_yes,
                user_no,
                dao_usdc,
                creator_usdc,
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
            data: pm_amm::client::args::Swap { direction: SwapDirection::UsdcToYes, amount_in: usdc, min_output: 0 }
                .data(),
        };
        self.send(&[ix], &[trader])
    }

    fn sweep_fees_ix(&self, fee_account: Pubkey, destination: Pubkey) -> Instruction {
        Instruction {
            program_id: pmamm::ID,
            accounts: pmamm::accounts::SweepFees {
                authority: authority(),
                fee_account,
                destination,
                token_program: TOKEN_PROGRAM,
            }
            .to_account_metas(None),
            data: pmamm::instruction::SweepFees {}.data(),
        }
    }

    fn sweep_fees(&mut self, fee_account: Pubkey, destination: Pubkey) -> TransactionResult {
        let ix = self.sweep_fees_ix(fee_account, destination);
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &[&keeper])
    }
}

/// Fails at the adapter instruction (index 1, after the compute budget) with `code`, raised by `program`.
fn assert_fails(result: TransactionResult, program: &Pubkey, code: u32) {
    let failed = result.expect_err("transaction should fail");
    assert_eq!(
        failed.err.to_string(),
        format!("Error processing Instruction 1: custom program error: {code:#x}"),
        "logs: {:#?}",
        failed.meta.logs
    );
    let raised = format!("Program {program} failed: custom program error: {code:#x}");
    assert!(failed.meta.logs.iter().any(|l| l == &raised), "no `{raised}` in {:#?}", failed.meta.logs);
}

fn events<E: Discriminator + AnchorDeserialize>(meta: &TransactionMetadata) -> Vec<E> {
    meta.logs
        .iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .map(|b64| base64::engine::general_purpose::STANDARD.decode(b64).unwrap())
        .filter_map(|data| data.strip_prefix(E::DISCRIMINATOR).map(|mut body| E::deserialize(&mut body).unwrap()))
        .collect()
}

fn adapter_market(pm_amm_market: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[MARKET_SEED, pm_amm_market.as_ref()], &pmamm::ID).0
}

#[test]
fn open_market_creates_a_pm_amm_market_the_pda_controls_and_the_opener_pays_for() {
    let mut env = Env::new();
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
    let name = b"More than 35 cars, buses, trucks at 14:20 UTC";
    assert_eq!(&market.name[..name.len()], name);
    assert!(market.name[name.len()..].iter().all(|&b| b == 0));
    for metadata in [pm.yes_metadata, pm.no_metadata] {
        assert_eq!(env.svm.get_account(&metadata).unwrap().owner, METADATA_PROGRAM);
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

    // The PDA paid every account pm-AMM created and was reimbursed to the lamport by the opener.
    let [opened] = events::<MarketOpened>(&meta).try_into().unwrap();
    let created = [pm.market, pm.yes_mint, pm.no_mint, pm.vault, pm.yes_metadata, pm.no_metadata];
    assert_eq!(opened.rent_paid, created.iter().map(|a| env.lamports(a)).sum::<u64>());
    assert_eq!(env.lamports(&authority()), AUTHORITY_FLOAT);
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
    let mut env = Env::new();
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
    let mut env = Env::new();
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
    let mut env = Env::new();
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
    let mut env = Env::new();
    let args = OpenArgs { window_start: NOW + 300, ..OpenArgs::default() };
    assert_fails(env.open_market(&args), &pm_amm::ID, PmAmmError::InvalidDuration.into());
    env.open_market(&OpenArgs { window_start: NOW + 301, ..args }).unwrap();
}

#[test]
fn open_market_rejects_an_opening_price_pm_amm_does_not_accept() {
    let mut env = Env::new();
    let args = OpenArgs { initial_price_bps: 99, ..OpenArgs::default() };
    assert_fails(env.open_market(&args), &pm_amm::ID, PmAmmError::InvalidPrice.into());
}

#[test]
fn open_market_rejects_another_collateral_mint() {
    let mut env = Env::new();
    let mut ix = env.open_market_ix(&OpenArgs::default());
    ix.accounts[4].pubkey = Pubkey::new_unique();
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintAddress.into());
}

#[test]
fn open_market_rejects_an_authority_that_is_not_the_pda() {
    let mut env = Env::new();
    let mut ix = env.open_market_ix(&OpenArgs::default());
    let impostor = Pubkey::new_unique();
    env.svm.airdrop(&impostor, AUTHORITY_FLOAT).unwrap();
    ix.accounts[1].pubkey = impostor;
    let keeper = env.keeper.insecure_clone();
    assert_fails(env.send(&[ix], &[&keeper]), &pmamm::ID, ErrorCode::ConstraintSeeds.into());
}

#[test]
fn open_market_rejects_a_pm_amm_market_that_is_not_the_pda_of_market_id() {
    let mut env = Env::new();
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
    let mut env = Env::new();
    env.open_market(&OpenArgs::default()).unwrap();
    // System program: "account already in use", at the adapter Market (created before the CPI).
    assert_fails(env.open_market(&OpenArgs::default()), &system_program::ID, 0);
}

#[test]
fn open_market_fails_while_the_authority_float_cannot_front_the_rent() {
    let mut env = Env::new();
    env.svm.set_account(authority(), Account::default()).unwrap();
    // System program: insufficient lamports, when pm-AMM creates its first account with the PDA paying.
    assert_fails(env.open_market(&OpenArgs::default()), &system_program::ID, 1);
}

#[test]
fn sweep_fees_rejects_accounts_that_are_not_pda_collateral_or_pool_collateral() {
    let mut env = Env::new();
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
