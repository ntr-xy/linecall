//! LiteSVM harness for the pmamm adapter: its SBF build plus the pm-AMM and Metaplex Token Metadata binaries dumped
//! from devnet (`fixtures/programs.json`, fetched by `bun scripts/fetch-programs.ts`). The tests are in `tests/`.

// Helpers pass LiteSVM's own `TransactionResult` through.
#![allow(clippy::result_large_err)]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Once;

use anchor_lang::prelude::{AccountInfo, Clock, Pubkey, Rent, Sysvar};
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::sysvar::SysvarId;
use anchor_lang::AnchorDeserialize;
use anchor_lang::{system_program, AccountDeserialize, Discriminator, InstructionData, ToAccountMetas};
use base64::Engine;
use litesvm::LiteSVM;
use pmamm::{AUTHORITY_SEED, COLLATERAL_MINT, MARKET_SEED};
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_keypair::Keypair;
use solana_program_option::COption;
use solana_program_pack::Pack;
use solana_signer::Signer;
use solana_transaction::Transaction;
use spl_associated_token_account_interface::address::get_associated_token_address;
use spl_associated_token_account_interface::instruction::create_associated_token_account_idempotent;

pub use anchor_lang::error::ErrorCode;
pub use bindings::pm_amm;
use bindings::pm_amm::types::SwapDirection;
pub use litesvm::types::{TransactionMetadata, TransactionResult};

#[allow(clippy::too_many_arguments)]
/// pm-AMM bindings of our own: the adapter's copy is built with the adapter's features, and under `idl-build`
/// declare_program! omits the error enum these tests match on.
mod bindings {
    use anchor_lang::prelude::*;
    declare_program!(pm_amm);
}

pub const TOKEN_PROGRAM: Pubkey = anchor_spl::token::ID;
pub const METADATA_PROGRAM: Pubkey = pmamm::TOKEN_METADATA_PROGRAM;
/// pm-AMM's fee recipient (`swap::PROTOCOL_DAO`); `swap` requires the DAO's collateral account.
pub const PROTOCOL_DAO: Pubkey = anchor_lang::pubkey!("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");

/// 2026-12-05T14:10:00Z; the round's window starts ten minutes later.
pub const NOW: i64 = 1_796_479_800;
pub const WINDOW_START: i64 = NOW + 600;
pub const USDC: u64 = 1_000_000;

fn repo(rel: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join(rel)
}

pub fn load(rel: &str, hint: &str) -> Vec<u8> {
    let path = repo(rel);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e} ({hint})", path.display()))
}

/// A program binary pinned in `fixtures/programs.json`, checked against its pinned id and sha256 before use.
pub fn pinned_program(name: &str, id: &Pubkey) -> Vec<u8> {
    let manifest: serde_json::Value =
        serde_json::from_slice(&load("fixtures/programs.json", "the pin manifest")).unwrap();
    let pin = &manifest[name];
    assert_eq!(pin["programId"].as_str(), Some(id.to_string().as_str()), "fixtures/programs.json: {name} id");
    let bytes = load(&format!("fixtures/programs/{name}.so"), "materialize it with bun scripts/fetch-programs.ts");
    let sha256: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        Some(sha256.as_str()),
        pin["sha256"].as_str(),
        "fixtures/programs/{name}.so is not the pinned binary (rerun bun scripts/fetch-programs.ts)"
    );
    bytes
}

/// The adapter's SBF binary, rebuilt once per test process with the only supported build route, so a test never runs
/// a stale `.so` (cargo-build-sbf is incremental: a fresh build is quick).
pub fn adapter_program() -> Vec<u8> {
    static BUILD: Once = Once::new();
    BUILD.call_once(|| {
        let out = Command::new(repo("scripts/build-sbf.sh")).arg("pmamm").output().expect("run scripts/build-sbf.sh");
        assert!(
            out.status.success(),
            "scripts/build-sbf.sh pmamm failed:\n{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    });
    load("target/deploy/pmamm.so", "written by scripts/build-sbf.sh pmamm")
}

pub fn authority() -> Pubkey {
    Pubkey::find_program_address(&[AUTHORITY_SEED], &pmamm::ID).0
}

/// The accounts pm-AMM derives for one market id.
pub struct PmAccounts {
    pub market: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub vault: Pubkey,
    pub yes_metadata: Pubkey,
    pub no_metadata: Pubkey,
}

impl PmAccounts {
    pub fn new(market_id: u64) -> Self {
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

pub struct OpenArgs {
    pub market_id: u64,
    pub round: Pubkey,
    pub feed: Pubkey,
    pub feed_tag: String,
    pub window_start: i64,
    pub threshold: u64,
    pub initial_price_bps: u16,
}

impl Default for OpenArgs {
    fn default() -> Self {
        Self {
            market_id: 7,
            round: Pubkey::new_unique(),
            feed: Pubkey::new_unique(),
            feed_tag: "SHJ1".into(),
            window_start: WINDOW_START,
            threshold: 35,
            initial_price_bps: 4_000,
        }
    }
}

pub struct Env {
    pub svm: LiteSVM,
    /// Keeper: opens markets and seeds liquidity.
    pub keeper: Keypair,
    pub usdc_authority: Keypair,
}

impl Default for Env {
    /// A fresh SVM with the three programs loaded, the clock at `NOW`, collateral at `COLLATERAL_MINT` and a funded
    /// keeper.
    fn default() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(pmamm::ID, &adapter_program()).unwrap();
        svm.add_program(pm_amm::ID, &pinned_program("pm_amm", &pm_amm::ID)).unwrap();
        svm.add_program(METADATA_PROGRAM, &pinned_program("mpl_token_metadata", &METADATA_PROGRAM)).unwrap();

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
        Self { svm, keeper, usdc_authority }
    }
}

impl Env {
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        let mut all = vec![ComputeBudgetInstruction::set_compute_unit_limit(1_400_000)];
        all.extend_from_slice(ixs);
        let tx =
            Transaction::new_signed_with_payer(&all, Some(&signers[0].pubkey()), signers, self.svm.latest_blockhash());
        let result = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        result
    }

    pub fn lamports(&self, address: &Pubkey) -> u64 {
        self.svm.get_account(address).map_or(0, |a| a.lamports)
    }

    pub fn token_balance(&self, address: &Pubkey) -> u64 {
        let account = self.svm.get_account(address).expect("token account exists");
        spl_token_interface::state::Account::unpack(&account.data).unwrap().amount
    }

    pub fn account<T: AccountDeserialize>(&self, address: &Pubkey) -> T {
        T::try_deserialize(&mut self.svm.get_account(address).expect("account exists").data.as_slice()).unwrap()
    }

    /// The Rent sysvar as the program sees it: its account deserialized into anchor's `Rent` the way `Sysvar<Rent>`
    /// does (LiteSVM's own `Rent` is a different solana-rent major).
    pub fn rent(&self) -> Rent {
        let id = <Rent as SysvarId>::id();
        let mut account = self.svm.get_account(&id).expect("rent sysvar");
        let info = AccountInfo::new(&id, false, false, &mut account.lamports, &mut account.data, &account.owner, false);
        Rent::clone(&Sysvar::<Rent>::from_account_info(&info).unwrap())
    }

    pub fn clock_to(&mut self, unix_timestamp: i64) {
        let mut clock: Clock = self.svm.get_sysvar();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar(&clock);
    }

    /// `owner`'s associated token account for `mint`, created if missing; `owner` may be off-curve (the PDA).
    pub fn ata(&mut self, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
        let keeper = self.keeper.insecure_clone();
        let ix = create_associated_token_account_idempotent(&keeper.pubkey(), owner, mint, &TOKEN_PROGRAM);
        self.send(&[ix], &[&keeper]).unwrap();
        get_associated_token_address(owner, mint)
    }

    pub fn mint_usdc(&mut self, to: &Pubkey, amount: u64) {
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
    pub fn wallet(&mut self, usdc: u64) -> (Keypair, Pubkey) {
        let wallet = Keypair::new();
        self.svm.airdrop(&wallet.pubkey(), 1_000_000_000).unwrap();
        let account = self.ata(&wallet.pubkey(), &COLLATERAL_MINT);
        self.mint_usdc(&account, usdc);
        (wallet, account)
    }

    pub fn open_market_ix(&self, args: &OpenArgs) -> Instruction {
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
                feed_tag: args.feed_tag.clone(),
                window_start: args.window_start,
                threshold: args.threshold,
                initial_price_bps: args.initial_price_bps,
            }
            .data(),
        }
    }

    pub fn open_market(&mut self, args: &OpenArgs) -> TransactionResult {
        let ix = self.open_market_ix(args);
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &[&keeper])
    }

    /// The keeper seeds liquidity with an ordinary pm-AMM deposit (not through the adapter).
    pub fn seed(&mut self, market_id: u64, usdc: u64) {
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
    pub fn buy_yes(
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

    pub fn sweep_fees_ix(&self, fee_account: Pubkey, destination: Pubkey) -> Instruction {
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

    pub fn sweep_fees(&mut self, fee_account: Pubkey, destination: Pubkey) -> TransactionResult {
        let ix = self.sweep_fees_ix(fee_account, destination);
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &[&keeper])
    }
}

/// Fails at the instruction after the compute budget (index 1) with `code`, raised by `program` itself rather than
/// passed up from a program it called.
pub fn assert_fails(result: TransactionResult, program: &Pubkey, code: u32) {
    let failed = result.expect_err("transaction should fail");
    assert_eq!(
        failed.err.to_string(),
        format!("Error processing Instruction 1: custom program error: {code:#x}"),
        "logs: {:#?}",
        failed.meta.logs
    );
    // The innermost failing program logs first; every caller up the CPI chain then repeats the error.
    let first_failure = failed.meta.logs.iter().find(|l| l.starts_with("Program ") && l.contains(" failed: "));
    let raised = format!("Program {program} failed: custom program error: {code:#x}");
    assert_eq!(first_failure, Some(&raised), "logs: {:#?}", failed.meta.logs);
}

pub fn events<E: Discriminator + AnchorDeserialize>(meta: &TransactionMetadata) -> Vec<E> {
    meta.logs
        .iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .map(|b64| base64::engine::general_purpose::STANDARD.decode(b64).unwrap())
        .filter_map(|data| data.strip_prefix(E::DISCRIMINATOR).map(|mut body| E::deserialize(&mut body).unwrap()))
        .collect()
}

pub fn adapter_market(pm_amm_market: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[MARKET_SEED, pm_amm_market.as_ref()], &pmamm::ID).0
}
