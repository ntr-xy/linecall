//! LiteSVM harness for the pmamm adapter: the adapter's and the oracle's SBF builds, plus the pm-AMM and Metaplex
//! Token Metadata binaries dumped from devnet (pinned in `pins.json`, fetched into `bin/` by
//! `bun scripts/fetch-programs.ts`). The tests are in `tests/`.
//!
//! The oracle runs for real: its config, a feed and rounds are created by its instructions. Two things are written
//! directly as fixtures, because producing them through the oracle would mean running hundreds of verified rounds:
//! a feed's history (clean rounds and hour-of-day statistics, via the oracle's own `HourStats::record`), and the
//! outcome a round settles with (via the oracle's own `OutcomeRecord::from`).

// Helpers pass LiteSVM's own `TransactionResult` through.
#![allow(clippy::result_large_err)]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;

use anchor_lang::event::EVENT_IX_TAG_LE;
use anchor_lang::prelude::{AccountInfo, Clock, Pubkey, Rent, Sysvar};
use anchor_lang::solana_program::instruction::Instruction;
use anchor_lang::solana_program::sysvar::SysvarId;
use anchor_lang::AnchorDeserialize;
use anchor_lang::{
    system_program, AccountDeserialize, AccountSerialize, Discriminator, InstructionData, ToAccountMetas,
};
use litesvm::LiteSVM;
use oracle::schedule::ALL_HOURS;
use oracle::state::{
    config_address, feed_address, pool_address, reward_vault_address, round_address, stake_vault_address,
    treasury_address, ConfigParams, Feed, Outcome, OutcomeRecord, PhaseDurations, Round, Tolerance,
};
use parallax_core::source::SourceLocator;
use pmamm::{AUTHORITY_SEED, COLLATERAL_MINT, MARKET_SEED};
use sha2::{Digest, Sha256};
use solana_account::Account;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_keypair::Keypair;
use solana_program_option::COption;
use solana_program_pack::Pack;
use solana_signer::Signer;
use solana_transaction::{Signature, Transaction};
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

/// The oracle's parameters here: no bond or penalties (verifiers don't take part), the Parallax phase timing.
pub const ORACLE_PARAMS: ConfigParams = ConfigParams {
    min_stake: 1,
    feed_bond: 0,
    slash_amount: 0,
    quorum: 2,
    tolerance: Tolerance { abs: 2, bps: 0 },
    phases: PhaseDurations { observe_secs: 180, commit_secs: 60, reveal_secs: 60 },
    round_retention_secs: 43_200,
    max_open_lead_secs: 7_200,
    allocation_bps: 10_000,
};
/// The default feed: a 10-minute cadence, tagged SHJ1.
pub const FEED_NAME: &str = "shinjuku-1";
pub const FEED_TAG: &str = "SHJ1";
pub const CADENCE: u32 = 600;
/// Each hour of the default feed's history: final values with mean 45 (4 per hour, 96 rounds feed-wide).
pub const HISTORY: [u64; 4] = [35, 57, 41, 47];
/// A threshold the default feed is eligible for.
pub const K: u64 = 45;
/// The spec every feed here registers with.
pub const SPEC_HASH: [u8; 32] = [7; 32];

fn repo(rel: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join(rel)
}

pub fn load(rel: &str, hint: &str) -> Vec<u8> {
    let path = repo(rel);
    std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e} ({hint})", path.display()))
}

/// A program binary pinned in `programs/pmamm-tests/pins.json`, checked against its pinned id and sha256 before use.
pub fn pinned_program(name: &str, id: &Pubkey) -> Vec<u8> {
    let manifest: serde_json::Value =
        serde_json::from_slice(&load("programs/pmamm-tests/pins.json", "the pin manifest")).unwrap();
    let pin = &manifest[name];
    assert_eq!(pin["programId"].as_str(), Some(id.to_string().as_str()), "programs/pmamm-tests/pins.json: {name} id");
    let bytes =
        load(&format!("programs/pmamm-tests/bin/{name}.so"), "materialize it with bun scripts/fetch-programs.ts");
    let sha256: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        Some(sha256.as_str()),
        pin["sha256"].as_str(),
        "programs/pmamm-tests/bin/{name}.so is not the pinned binary (rerun bun scripts/fetch-programs.ts)"
    );
    bytes
}

const HARNESS_TARGET: &str = "target/sbf-harness";

/// The SBF binary of `programs/<name>`, rebuilt once per test process with the only supported build route, so a test
/// never runs a stale `.so` (cargo-build-sbf is incremental: a fresh build is quick).
pub fn sbf_program(name: &str) -> Vec<u8> {
    static BUILT: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let mut built = BUILT.lock().unwrap_or_else(|poisoned| panic!("an earlier build failed: {poisoned}"));
    if !built.iter().any(|b| b == name) {
        // In a target dir of its own: the IDL step compiles the program crates for the host with other features,
        // which in this cargo's target dir would replace rlibs this test run still links (doctests).
        let out = Command::new(repo("scripts/build-sbf.sh"))
            .arg(name)
            .env("CARGO_TARGET_DIR", repo(HARNESS_TARGET))
            .output()
            .expect("run scripts/build-sbf.sh");
        assert!(
            out.status.success(),
            "scripts/build-sbf.sh {name} failed:\n{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        built.push(name.to_string());
    }
    load(&format!("{HARNESS_TARGET}/deploy/{name}.so"), "written by scripts/build-sbf.sh")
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

#[derive(Clone, Copy)]
pub struct OpenArgs {
    pub market_id: u64,
    pub threshold: u64,
    pub feed: Pubkey,
    pub round: Pubkey,
}

pub struct Env {
    pub svm: LiteSVM,
    /// Keeper: opens rounds and markets, seeds liquidity, resolves.
    pub keeper: Keypair,
    pub usdc_authority: Keypair,
    /// The default feed (with history) and its round for `WINDOW_START` (pending).
    pub feed: Pubkey,
    pub round: Pubkey,
    /// Every transaction sent, by signature.
    sent: HashMap<Signature, Sent>,
}

/// What `Env` keeps of a transaction it sent.
struct Sent {
    /// The transaction's account keys, which its inner instructions index.
    account_keys: Vec<Pubkey>,
    succeeded: bool,
}

impl Default for Env {
    /// A fresh SVM with the four programs loaded and the clock at `NOW`: collateral at `COLLATERAL_MINT`, a funded
    /// keeper, the oracle configured on that mint, the default feed with `HISTORY` in every hour, and its round for
    /// `WINDOW_START` opened.
    fn default() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(pmamm::ID, &sbf_program("pmamm")).unwrap();
        svm.add_program(oracle::ID, &sbf_program("oracle")).unwrap();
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
        let mut env = Self {
            svm,
            keeper,
            usdc_authority,
            feed: Pubkey::default(),
            round: Pubkey::default(),
            sent: HashMap::new(),
        };
        env.configure_oracle();
        env.feed = env.feed_with_history(FEED_NAME, FEED_TAG, CADENCE, 0, &HISTORY);
        env.round = env.open_round(env.feed, WINDOW_START);
        env
    }
}

impl Env {
    /// Default arguments for opening a market on the default feed's pending round.
    pub fn open_args(&self) -> OpenArgs {
        OpenArgs { market_id: 7, threshold: K, feed: self.feed, round: self.round }
    }

    // -- oracle ------------------------------------------------------------------------------------------------------

    /// `init_config` with `ORACLE_PARAMS` on `COLLATERAL_MINT`, signed by the keeper as the oracle's upgrade authority.
    fn configure_oracle(&mut self) {
        // LiteSVM deploys with no upgrade authority; record the keeper as upgrade authority, as a real deploy would.
        // UpgradeableLoaderState::ProgramData: u32 tag 3, u64 slot, Option<Pubkey>.
        let program_data = Pubkey::find_program_address(
            &[oracle::ID.as_ref()],
            &anchor_lang::solana_program::bpf_loader_upgradeable::ID,
        )
        .0;
        let mut pd = self.svm.get_account(&program_data).unwrap();
        assert_eq!(pd.data[..4], 3u32.to_le_bytes());
        pd.data[12] = 1;
        pd.data[13..45].copy_from_slice(self.keeper.pubkey().as_ref());
        self.svm.set_account(program_data, pd).unwrap();

        let accounts = oracle::accounts::InitConfig {
            authority: self.keeper.pubkey(),
            oracle_program: oracle::ID,
            program_data,
            config: config_address(),
            pool: pool_address(),
            mint: COLLATERAL_MINT,
            stake_vault: stake_vault_address(&COLLATERAL_MINT),
            reward_vault: reward_vault_address(&COLLATERAL_MINT),
            treasury: treasury_address(&COLLATERAL_MINT),
            token_program: TOKEN_PROGRAM,
            system_program: system_program::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let ix = oracle_ix(accounts, oracle::instruction::InitConfig { params: ORACLE_PARAMS });
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &[&keeper]).unwrap();
    }

    /// Registers a feed (no bond), marks it rewarded and gives it `history` as the final values of every hour of the
    /// day, as if that many days of rounds had settled: eligible for thresholds inside the history's spread.
    pub fn feed_with_history(&mut self, name: &str, tag: &str, cadence: u32, offset: u32, history: &[u64]) -> Pubkey {
        let feed = self.register_feed(name, tag, cadence, offset);
        self.set_feed_rewarded(feed, true);
        self.record_history(feed, history);
        feed
    }

    /// Records `history` as the final values of every hour of the day under the feed's current spec, through the
    /// oracle's own `Feed::record_value` (fixture: see the crate docs).
    pub fn record_history(&mut self, feed: Pubkey, history: &[u64]) {
        for hour in 0..24 {
            self.record_hour(feed, hour, history);
        }
    }

    /// Records `values` as final values of UTC hour `hour` under the feed's current spec (fixture, as
    /// [`Env::record_history`]).
    pub fn record_hour(&mut self, feed: Pubkey, hour: i64, values: &[u64]) {
        let mut state: Feed = self.account(&feed);
        for &value in values {
            state.record_value(hour * 3_600, value).unwrap();
        }
        self.put_oracle_account(&feed, &state);
    }

    /// Registers a feed with no history, operating every hour.
    pub fn register_feed(&mut self, name: &str, tag: &str, cadence: u32, offset: u32) -> Pubkey {
        self.register_feed_with_hours(name, tag, cadence, offset, ALL_HOURS)
    }

    /// Registers a feed with no history and these operating hours.
    pub fn register_feed_with_hours(&mut self, name: &str, tag: &str, cadence: u32, offset: u32, hours: u32) -> Pubkey {
        let keeper = self.keeper.insecure_clone();
        let creator_token = self.ata(&keeper.pubkey(), &COLLATERAL_MINT);
        let accounts = oracle::accounts::RegisterFeed {
            creator: keeper.pubkey(),
            config: config_address(),
            feed: feed_address(name),
            creator_token,
            stake_vault: stake_vault_address(&COLLATERAL_MINT),
            token_program: TOKEN_PROGRAM,
            system_program: system_program::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let data = oracle::instruction::RegisterFeed {
            name: name.into(),
            tag: tag.into(),
            spec_hash: SPEC_HASH,
            spec_uri: "https://parallax.example/v1/specs/0707".into(),
            cadence_secs: cadence,
            offset_secs: offset,
            hours,
            source: SourceLocator::parse("youtube:ErHJBXTmm2Q").unwrap().into(),
            source_operator: keeper.pubkey(),
        };
        self.send(&[oracle_ix(accounts, data)], &[&keeper]).unwrap();
        feed_address(name)
    }

    /// The oracle's `set_feed_rewarded` (the keeper is the config authority here).
    pub fn set_feed_rewarded(&mut self, feed: Pubkey, rewarded: bool) {
        let keeper = self.keeper.insecure_clone();
        let accounts = oracle::accounts::FeedByConfigAuthority {
            authority: keeper.pubkey(),
            config: config_address(),
            feed,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let ix = oracle_ix(accounts, oracle::instruction::SetFeedRewarded { rewarded });
        self.send(&[ix], &[&keeper]).unwrap();
    }

    /// The oracle's `set_feed_hours`, by the keeper: the config authority, so the custodian of any rewarded feed.
    pub fn set_feed_hours(&mut self, feed: Pubkey, hours: u32) {
        let keeper = self.keeper.insecure_clone();
        let accounts = oracle::accounts::SetFeedHours {
            config: config_address(),
            feed,
            authority: keeper.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[oracle_ix(accounts, oracle::instruction::SetFeedHours { hours })], &[&keeper]).unwrap();
    }

    /// The oracle's `update_feed_spec`, by the keeper: the config authority, so the custodian of any rewarded feed.
    pub fn update_feed_spec(&mut self, feed: Pubkey, spec_hash: [u8; 32]) {
        let keeper = self.keeper.insecure_clone();
        let accounts = oracle::accounts::UpdateFeedSpec {
            config: config_address(),
            feed,
            authority: keeper.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let data =
            oracle::instruction::UpdateFeedSpec { spec_hash, spec_uri: "https://parallax.example/v1/specs/new".into() };
        self.send(&[oracle_ix(accounts, data)], &[&keeper]).unwrap();
    }

    /// The oracle's `retire_feed`, by the keeper: the feeds' creator and the config authority, so their custodian.
    pub fn retire_feed(&mut self, feed: Pubkey) {
        let keeper = self.keeper.insecure_clone();
        let destination = self.ata(&keeper.pubkey(), &COLLATERAL_MINT);
        let accounts = oracle::accounts::RetireFeed {
            config: config_address(),
            feed,
            destination,
            stake_vault: stake_vault_address(&COLLATERAL_MINT),
            token_program: TOKEN_PROGRAM,
            authority: keeper.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[oracle_ix(accounts, oracle::instruction::RetireFeed {})], &[&keeper]).unwrap();
    }

    /// The oracle's `close_round` (permissionless; the rent goes to the round's payer, the keeper here).
    pub fn try_close_round(&mut self, round: Pubkey) -> TransactionResult {
        let keeper = self.keeper.insecure_clone();
        let accounts = oracle::accounts::CloseRound {
            round,
            payer: keeper.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[oracle_ix(accounts, oracle::instruction::CloseRound {})], &[&keeper])
    }

    /// The oracle's `open_round` (permissionless). A window that has already started gets a round that is
    /// `Failed { NotOpened }` at once.
    pub fn try_open_round(&mut self, feed: Pubkey, window_start: i64) -> TransactionResult {
        let keeper = self.keeper.insecure_clone();
        let accounts = oracle::accounts::OpenRound {
            payer: keeper.pubkey(),
            config: config_address(),
            feed,
            round: round_address(&feed, window_start),
            system_program: system_program::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[oracle_ix(accounts, oracle::instruction::OpenRound { window_start })], &[&keeper])
    }

    pub fn open_round(&mut self, feed: Pubkey, window_start: i64) -> Pubkey {
        self.try_open_round(feed, window_start).unwrap();
        round_address(&feed, window_start)
    }

    /// Settles `round` with `outcome`, as the oracle's finalize would (fixture: see the crate docs).
    pub fn settle_round(&mut self, round: &Pubkey, outcome: Outcome) {
        let mut state: Round = self.account(round);
        assert_eq!(state.outcome().unwrap(), Outcome::Pending, "settling a settled round");
        state.result = OutcomeRecord::from(outcome);
        state.settled_at = self.now();
        self.put_oracle_account(round, &state);
    }

    /// Rewrites an oracle account in place (same size, lamports and owner).
    pub fn put_oracle_account<T: AccountSerialize>(&mut self, address: &Pubkey, value: &T) {
        let mut account = self.svm.get_account(address).unwrap();
        assert_eq!(account.owner, oracle::ID);
        let mut data = Vec::with_capacity(account.data.len());
        value.try_serialize(&mut data).unwrap();
        assert!(data.len() <= account.data.len());
        data.resize(account.data.len(), 0);
        account.data = data;
        self.svm.set_account(*address, account).unwrap();
    }

    // -- transactions ------------------------------------------------------------------------------------------------

    /// Sends `ixs` after a compute-unit limit of 1 400 000, the most a transaction may request: tests that are not
    /// about compute never run out of it.
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionResult {
        self.send_with_compute_limit(ixs, signers, 1_400_000)
    }

    /// Sends `ixs` after a compute-unit limit of `limit`, as a client requests it: the transaction fails if it needs
    /// more.
    pub fn send_with_compute_limit(
        &mut self,
        ixs: &[Instruction],
        signers: &[&Keypair],
        limit: u32,
    ) -> TransactionResult {
        let mut all = vec![ComputeBudgetInstruction::set_compute_unit_limit(limit)];
        all.extend_from_slice(ixs);
        let tx =
            Transaction::new_signed_with_payer(&all, Some(&signers[0].pubkey()), signers, self.svm.latest_blockhash());
        let (signature, account_keys) = (tx.signatures[0], tx.message.account_keys.clone());
        let result = self.svm.send_transaction(tx);
        self.sent.insert(signature, Sent { account_keys, succeeded: result.is_ok() });
        self.svm.expire_blockhash();
        result
    }

    /// The account keys of a transaction this Env sent.
    pub fn account_keys(&self, meta: &TransactionMetadata) -> &[Pubkey] {
        &self.sent_transaction(meta).account_keys
    }

    /// The events `E` the adapter emitted in a successful transaction, in order (`inner_events`). Panics if the
    /// transaction failed: its inner instructions may still hold events of the instructions before the one that
    /// failed, none of which took effect.
    pub fn events<E: Discriminator + AnchorDeserialize>(&self, meta: &TransactionMetadata) -> Vec<E> {
        assert!(self.sent_transaction(meta).succeeded, "events of a failed transaction");
        inner_events(self.account_keys(meta), meta)
    }

    fn sent_transaction(&self, meta: &TransactionMetadata) -> &Sent {
        self.sent.get(&meta.signature).expect("a transaction sent by this Env")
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

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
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
                feed: args.feed,
                round: args.round,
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
                event_authority: PMAMM_EVENT_AUTHORITY,
                program: pmamm::ID,
            }
            .to_account_metas(None),
            data: pmamm::instruction::OpenMarket { market_id: args.market_id, threshold: args.threshold }.data(),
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

    /// The adapter Market of `market_id`.
    pub fn market(&self, market_id: u64) -> pmamm::Market {
        self.account(&adapter_market(&PmAccounts::new(market_id).market))
    }

    /// `resolve` for `market_id`, with the round its Market follows now.
    pub fn resolve_ix(&self, market_id: u64) -> Instruction {
        let pm_amm_market = PmAccounts::new(market_id).market;
        let market = self.market(market_id);
        Instruction {
            program_id: pmamm::ID,
            accounts: pmamm::accounts::Resolve {
                market: adapter_market(&pm_amm_market),
                feed: market.feed,
                round: round_address(&market.feed, market.window_start),
                authority: authority(),
                pm_amm_market,
                pm_amm_program: pm_amm::ID,
                event_authority: PMAMM_EVENT_AUTHORITY,
                program: pmamm::ID,
            }
            .to_account_metas(None),
            data: pmamm::instruction::Resolve {}.data(),
        }
    }

    pub fn resolve(&mut self, market_id: u64) -> TransactionResult {
        let ix = self.resolve_ix(market_id);
        let keeper = self.keeper.insecure_clone();
        self.send(&[ix], &[&keeper])
    }

    /// pm-AMM's record of `market_id`'s resolution, in the adapter's terms.
    pub fn pm_amm_outcome(&self, market_id: u64) -> pmamm::MarketStatus {
        let market: pm_amm::accounts::Market = self.account(&PmAccounts::new(market_id).market);
        // pm-AMM's `set_winning_side`: 1 YES, 2 NO.
        match (market.resolved, market.winning_side) {
            (false, _) => pmamm::MarketStatus::Unresolved,
            (true, 1) => pmamm::MarketStatus::Yes,
            (true, 2) => pmamm::MarketStatus::No,
            (true, other) => panic!("winning_side {other}"),
        }
    }

    pub fn sweep_fees_ix(&self, fee_account: Pubkey, destination: Pubkey) -> Instruction {
        Instruction {
            program_id: pmamm::ID,
            accounts: pmamm::accounts::SweepFees {
                authority: authority(),
                fee_account,
                destination,
                token_program: TOKEN_PROGRAM,
                event_authority: PMAMM_EVENT_AUTHORITY,
                program: pmamm::ID,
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

/// The adapter's event authority: Anchor's `["__event_authority"]` PDA, which signs every adapter event self-CPI.
pub const PMAMM_EVENT_AUTHORITY: Pubkey = pmamm::EVENT_AUTHORITY_AND_BUMP.0;
/// The oracle's event authority, an account of every oracle instruction.
pub const ORACLE_EVENT_AUTHORITY: Pubkey = oracle::EVENT_AUTHORITY_AND_BUMP.0;

/// The events `E` the adapter emitted in this transaction's inner instructions, in order, whether or not the
/// transaction succeeded (that is the caller's to check: see `Env::events`). An event is an inner instruction of the
/// adapter whose only account is its event authority and whose data is Anchor's event tag (`EVENT_IX_TAG_LE`), the
/// event's discriminator and its fields. `account_keys` are the transaction's, which the inner instructions index.
pub fn inner_events<E: Discriminator + AnchorDeserialize>(
    account_keys: &[Pubkey],
    meta: &TransactionMetadata,
) -> Vec<E> {
    let key = |index: u8| account_keys[index as usize];
    meta.inner_instructions
        .iter()
        .flatten()
        .map(|inner| &inner.instruction)
        .filter(|ix| key(ix.program_id_index) == pmamm::ID)
        .filter_map(|ix| {
            let event = ix.data.strip_prefix(EVENT_IX_TAG_LE)?;
            let accounts: Vec<Pubkey> = ix.accounts.iter().map(|&i| key(i)).collect();
            assert_eq!(accounts, [PMAMM_EVENT_AUTHORITY], "an adapter event not by its event authority");
            let body = event.strip_prefix(E::DISCRIMINATOR)?;
            Some(E::deserialize(&mut &body[..]).unwrap())
        })
        .collect()
}

pub fn oracle_ix(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction { program_id: oracle::ID, accounts: accounts.to_account_metas(None), data: data.data() }
}

pub fn adapter_market(pm_amm_market: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[MARKET_SEED, pm_amm_market.as_ref()], &pmamm::ID).0
}
