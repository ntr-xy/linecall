//! LiteSVM harness: loads the SBF build (`scripts/build-sbf.sh oracle`, rebuilt once per process), creates the
//! config and a stake mint, and wraps every instruction. Token accounts are written directly as SPL Token state; everything else goes through
//! the program.

use std::collections::HashMap;
use std::path::Path;
use std::process::Command;
use std::sync::Once;

use anchor_lang::event::EVENT_IX_TAG_LE;
use anchor_lang::prelude::{AccountDeserialize, Clock, Pubkey};
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::{AccountSerialize, AnchorDeserialize, Discriminator, InstructionData, Space, ToAccountMetas};
use anchor_spl::token::spl_token;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use oracle::error::OracleError;
use oracle::schedule::ALL_HOURS;
use oracle::state::*;
use parallax_core::commitment::{commitment, Reveal};
use parallax_core::source::SourceLocator;
use parallax_core::status::ReadingStatus;
use solana_account::Account;
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::{Signature, Transaction};

/// The oracle's SBF build, made once per test process with the only supported build route (`scripts/build-sbf.sh`;
/// incremental, so quick when fresh), so a test never runs a stale binary. In a target dir of its own: the IDL step
/// compiles this crate for the host with other features, which in this cargo's target dir would replace rlibs the
/// test run still links.
pub fn program_so() -> Vec<u8> {
    static BUILD: Once = Once::new();
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let target = root.join("target/sbf-harness");
    BUILD.call_once(|| {
        let out = Command::new(root.join("scripts/build-sbf.sh"))
            .arg("oracle")
            .env("CARGO_TARGET_DIR", &target)
            .output()
            .expect("run scripts/build-sbf.sh");
        assert!(
            out.status.success(),
            "scripts/build-sbf.sh oracle failed:\n{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
    });
    std::fs::read(target.join("deploy/oracle.so")).expect("written by scripts/build-sbf.sh oracle")
}

/// 2026-12-05T09:00:00Z: on every cadence used here, UTC hour 9.
pub const T0: i64 = 1_796_461_200;
pub const CADENCE: u32 = 600;

pub const PARAMS: ConfigParams = ConfigParams {
    min_stake: 1_000,
    feed_bond: 500,
    slash_amount: 100,
    quorum: 2,
    tolerance: Tolerance { abs: 2, bps: 0 },
    phases: PhaseDurations { observe_secs: 180, commit_secs: 60, reveal_secs: 60 },
    round_retention_secs: 43_200,
    max_open_lead_secs: 7_200,
    allocation_bps: 10_000,
};

/// What `Env::verifier` stakes: the minimum plus four penalties, so a verifier can have up to four commits open.
pub const STAKE: u64 = PARAMS.min_stake + 4 * PARAMS.slash_amount;

pub const ROOT_A: [u8; 32] = [0xaa; 32];
pub const ROOT_B: [u8; 32] = [0xbb; 32];
pub const ROOT_C: [u8; 32] = [0xcc; 32];

pub type TxResult = Result<TransactionMetadata, Box<FailedTransactionMetadata>>;

/// The Tokyo spec hash, from the golden vectors.
pub fn tokyo_spec_hash() -> [u8; 32] {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../vectors/spec_hash.json");
    let doc: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let case = doc["valid"].as_array().unwrap().iter().find(|c| c["name"] == "tokyo-yasukuni v1").unwrap();
    hex32(case["hash"].as_str().unwrap())
}

/// A source locator from its text form (`parallax_core::source`).
pub fn source(text: &str) -> SourceLocatorParts {
    SourceLocator::parse(text).unwrap().into()
}

/// The Tokyo stream every test feed is registered on.
pub fn tokyo_source() -> SourceLocatorParts {
    source("youtube:ErHJBXTmm2Q")
}

/// The oracle's event authority: Anchor's `["__event_authority"]` PDA, which signs every event self-CPI.
pub const ORACLE_EVENT_AUTHORITY: Pubkey = oracle::EVENT_AUTHORITY_AND_BUMP.0;

/// The events `E` the oracle emitted in this transaction's inner instructions, in order, whether or not the
/// transaction succeeded (that is the caller's to check: see `Env::events`). An event is an inner instruction of the
/// oracle whose only account is its event authority and whose data is Anchor's event tag (`EVENT_IX_TAG_LE`), the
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
        .filter(|ix| key(ix.program_id_index) == oracle::ID)
        .filter_map(|ix| {
            let event = ix.data.strip_prefix(EVENT_IX_TAG_LE)?;
            let accounts: Vec<Pubkey> = ix.accounts.iter().map(|&i| key(i)).collect();
            assert_eq!(accounts, [ORACLE_EVENT_AUTHORITY], "an oracle event not by its event authority");
            let body = event.strip_prefix(E::DISCRIMINATOR)?;
            Some(E::deserialize(&mut &body[..]).unwrap())
        })
        .collect()
}

pub fn hex32(s: &str) -> [u8; 32] {
    hex::decode(s).unwrap().try_into().unwrap()
}

/// Asserts that the transaction failed in its last instruction with this program error.
#[track_caller]
pub fn assert_err(result: TxResult, expected: OracleError) {
    let code = anchor_lang::error::ERROR_CODE_OFFSET + expected as u32;
    match result {
        Ok(_) => panic!("expected {expected:?}, but the transaction succeeded"),
        Err(failed) => {
            let got = format!("{:?}", failed.err);
            assert!(
                got.ends_with(&format!("Custom({code}))")),
                "expected {expected:?} ({code}), got {got}\n{:#?}",
                failed.meta.logs
            );
        }
    }
}

/// Asserts that the transaction failed with an Anchor framework error.
#[track_caller]
pub fn assert_anchor_err(result: TxResult, expected: anchor_lang::error::ErrorCode) {
    let code = expected as u32;
    match result {
        Ok(_) => panic!("expected {expected:?}, but the transaction succeeded"),
        Err(failed) => {
            let got = format!("{:?}", failed.err);
            assert!(got.ends_with(&format!("Custom({code}))")), "expected {expected:?} ({code}), got {got}");
        }
    }
}

#[track_caller]
pub fn assert_ok(result: TxResult) -> TransactionMetadata {
    match result {
        Ok(meta) => meta,
        Err(failed) => panic!("transaction failed: {:?}\n{:#?}", failed.err, failed.meta.logs),
    }
}

/// Reveal arguments as sent, including ones `Reveal::new` would refuse.
#[derive(Clone, Copy, Debug)]
pub struct RawReveal {
    pub value: u64,
    pub root: [u8; 32],
    pub status: u8,
    pub salt: [u8; 32],
}

/// What a verifier read and commits to.
#[derive(Clone, Copy, Debug)]
pub struct Reading {
    pub value: u64,
    pub root: [u8; 32],
    pub status: ReadingStatus,
    pub salt: [u8; 32],
}

impl Reading {
    pub fn ok(value: u64, root: [u8; 32]) -> Self {
        Self { value, root, status: ReadingStatus::Ok, salt: salt_for(value, &root) }
    }

    pub fn failed(status: ReadingStatus, root: [u8; 32]) -> Self {
        Self { value: 0, root, status, salt: salt_for(status.code() as u64 + 1_000_000, &root) }
    }

    pub fn raw(&self) -> RawReveal {
        RawReveal { value: self.value, root: self.root, status: self.status.code(), salt: self.salt }
    }

    pub fn commitment(&self, round: &Pubkey, verifier: &Pubkey) -> [u8; 32] {
        let reveal = Reveal::new(self.value, self.root, self.status).unwrap();
        commitment(&round.to_bytes(), &verifier.to_bytes(), &reveal, &self.salt)
    }
}

fn salt_for(value: u64, root: &[u8; 32]) -> [u8; 32] {
    let mut salt = *root;
    salt[..8].copy_from_slice(&value.to_le_bytes());
    salt[31] ^= 0x5a;
    salt
}

pub struct TestVerifier {
    pub authority: Keypair,
    pub operator: Keypair,
    pub address: Pubkey,
    pub token: Pubkey,
}

pub struct Env {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub mint: Pubkey,
    /// Every transaction sent, by signature.
    sent: HashMap<Signature, Sent>,
}

/// What `Env` keeps of a transaction it sent.
struct Sent {
    /// The transaction's account keys, which its inner instructions index.
    account_keys: Vec<Pubkey>,
    succeeded: bool,
}

pub fn program_data_address() -> Pubkey {
    Pubkey::find_program_address(&[oracle::ID.as_ref()], &anchor_lang::solana_program::bpf_loader_upgradeable::ID).0
}

pub fn ix(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction { program_id: oracle::ID, accounts: accounts.to_account_metas(None), data: data.data() }
}

impl Env {
    /// The program deployed with `admin` as upgrade authority and a stake mint, without a config.
    pub fn bare() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(oracle::ID, &program_so()).unwrap();
        let admin = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();

        // LiteSVM deploys with no upgrade authority; record `admin` as the upgrade authority, as a real deploy would.
        let pd_address = program_data_address();
        let mut pd = svm.get_account(&pd_address).unwrap();
        // UpgradeableLoaderState::ProgramData: u32 tag 3, u64 slot, Option<Pubkey>.
        assert_eq!(pd.data[..4], 3u32.to_le_bytes());
        pd.data[12] = 1;
        pd.data[13..45].copy_from_slice(admin.pubkey().as_ref());
        svm.set_account(pd_address, pd).unwrap();

        let mint = Pubkey::new_unique();
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint {
            mint_authority: Some(admin.pubkey()).into(),
            supply: 0,
            decimals: 6,
            is_initialized: true,
            freeze_authority: None.into(),
        }
        .pack_into_slice(&mut data);
        let lamports = svm.minimum_balance_for_rent_exemption(data.len());
        svm.set_account(mint, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 })
            .unwrap();

        let mut env = Self { svm, admin, mint, sent: HashMap::new() };
        env.warp_to(T0);
        env
    }

    /// Program, mint and config with `params`.
    pub fn new(params: ConfigParams) -> Self {
        let mut env = Self::bare();
        let admin = env.admin.insecure_clone();
        assert_ok(env.init_config(&admin, params));
        env
    }

    pub fn init_config(&mut self, authority: &Keypair, params: ConfigParams) -> TxResult {
        let accounts = oracle::accounts::InitConfig {
            authority: authority.pubkey(),
            oracle_program: oracle::ID,
            program_data: program_data_address(),
            config: config_address(),
            pool: pool_address(),
            mint: self.mint,
            stake_vault: stake_vault_address(&self.mint),
            reward_vault: reward_vault_address(&self.mint),
            treasury: treasury_address(&self.mint),
            token_program: spl_token::ID,
            system_program: anchor_lang::system_program::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::InitConfig { params })], authority, &[])
    }

    pub fn update_config(&mut self, authority: &Keypair, params: ConfigParams) -> TxResult {
        let accounts = oracle::accounts::ConfigAuthority {
            authority: authority.pubkey(),
            config: config_address(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::UpdateConfig { params })], authority, &[])
    }

    pub fn propose_authority(&mut self, authority: &Keypair, new_authority: Option<Pubkey>) -> TxResult {
        let accounts = oracle::accounts::ConfigAuthority {
            authority: authority.pubkey(),
            config: config_address(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::ProposeAuthority { new_authority })], authority, &[])
    }

    pub fn accept_authority(&mut self, new_authority: &Keypair) -> TxResult {
        let accounts = oracle::accounts::AcceptAuthority {
            new_authority: new_authority.pubkey(),
            config: config_address(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::AcceptAuthority {})], new_authority, &[])
    }

    pub fn update_feed_terms(
        &mut self,
        authority: &Keypair,
        feed: Pubkey,
        quorum: u8,
        tolerance: Tolerance,
    ) -> TxResult {
        let accounts = oracle::accounts::FeedByConfigAuthority {
            authority: authority.pubkey(),
            config: config_address(),
            feed,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::UpdateFeedTerms { quorum, tolerance })], authority, &[])
    }

    pub fn set_feed_rewarded(&mut self, authority: &Keypair, feed: Pubkey, rewarded: bool) -> TxResult {
        let accounts = oracle::accounts::FeedByConfigAuthority {
            authority: authority.pubkey(),
            config: config_address(),
            feed,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::SetFeedRewarded { rewarded })], authority, &[])
    }

    fn set_verifier_status(&mut self, authority: &Keypair, verifier: Pubkey, approve: bool) -> TxResult {
        let accounts = oracle::accounts::SetVerifierStatus {
            authority: authority.pubkey(),
            config: config_address(),
            verifier,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let instruction = if approve {
            ix(accounts, oracle::instruction::ApproveVerifier {})
        } else {
            ix(accounts, oracle::instruction::RevokeVerifier {})
        };
        self.send(&[instruction], authority, &[])
    }

    pub fn withdraw_treasury(&mut self, authority: &Keypair, destination: Pubkey, amount: u64) -> TxResult {
        let accounts = oracle::accounts::WithdrawTreasury {
            authority: authority.pubkey(),
            config: config_address(),
            treasury: treasury_address(&self.mint),
            destination,
            token_program: spl_token::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::WithdrawTreasury { amount })], authority, &[])
    }

    pub fn approve_verifier(&mut self, authority: &Keypair, verifier: Pubkey) -> TxResult {
        self.set_verifier_status(authority, verifier, true)
    }

    pub fn revoke_verifier(&mut self, authority: &Keypair, verifier: Pubkey) -> TxResult {
        self.set_verifier_status(authority, verifier, false)
    }

    // -- chain access ------------------------------------------------------------------------------------------------

    pub fn send(&mut self, ixs: &[Instruction], payer: &Keypair, signers: &[&Keypair]) -> TxResult {
        let mut all: Vec<&Keypair> = vec![payer];
        all.extend_from_slice(signers);
        let message = Message::new(ixs, Some(&payer.pubkey()));
        let tx = Transaction::new(&all, message, self.svm.latest_blockhash());
        let (signature, account_keys) = (tx.signatures[0], tx.message.account_keys.clone());
        let result = self.svm.send_transaction(tx).map_err(Box::new);
        self.sent.insert(signature, Sent { account_keys, succeeded: result.is_ok() });
        self.svm.expire_blockhash();
        result
    }

    /// The account keys of a transaction this Env sent.
    pub fn account_keys(&self, meta: &TransactionMetadata) -> &[Pubkey] {
        &self.sent_transaction(meta).account_keys
    }

    /// The events `E` the oracle emitted in a successful transaction, in order (`inner_events`). Panics if the
    /// transaction failed: its inner instructions may still hold events of the instructions before the one that
    /// failed, none of which took effect.
    pub fn events<E: Discriminator + AnchorDeserialize>(&self, meta: &TransactionMetadata) -> Vec<E> {
        assert!(self.sent_transaction(meta).succeeded, "events of a failed transaction");
        inner_events(self.account_keys(meta), meta)
    }

    fn sent_transaction(&self, meta: &TransactionMetadata) -> &Sent {
        self.sent.get(&meta.signature).expect("a transaction sent by this Env")
    }

    /// The one event `E` the oracle emitted in a successful transaction.
    pub fn one<E: Discriminator + AnchorDeserialize>(&self, meta: &TransactionMetadata) -> E {
        let mut all = self.events::<E>(meta);
        assert_eq!(all.len(), 1, "expected exactly one event");
        all.pop().unwrap()
    }

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }

    pub fn warp_to(&mut self, unix_timestamp: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = unix_timestamp;
        clock.slot += 1;
        self.svm.set_sysvar(&clock);
    }

    pub fn funded(&mut self) -> Keypair {
        let kp = Keypair::new();
        self.svm.airdrop(&kp.pubkey(), 10_000_000_000).unwrap();
        kp
    }

    pub fn lamports(&self, address: &Pubkey) -> u64 {
        self.svm.get_account(address).map_or(0, |a| a.lamports)
    }

    pub fn exists(&self, address: &Pubkey) -> bool {
        self.svm.get_account(address).is_some_and(|a| a.lamports > 0)
    }

    pub fn get<T: AccountDeserialize>(&self, address: &Pubkey) -> T {
        let account = self.svm.get_account(address).unwrap_or_else(|| panic!("no account {address}"));
        T::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    /// Writes a program-owned account (a test fixture), sized as the program would allocate it.
    pub fn put<T: AccountSerialize + Space>(&mut self, address: Pubkey, value: &T) {
        let mut data = Vec::with_capacity(8 + T::INIT_SPACE);
        value.try_serialize(&mut data).unwrap();
        data.resize(8 + T::INIT_SPACE, 0);
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(address, Account { lamports, data, owner: oracle::ID, executable: false, rent_epoch: 0 })
            .unwrap();
    }

    /// A token account of the stake mint owned by `owner`, holding `amount`.
    pub fn token_account(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let address = Pubkey::new_unique();
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account {
            mint: self.mint,
            owner: *owner,
            amount,
            delegate: None.into(),
            state: spl_token::state::AccountState::Initialized,
            is_native: None.into(),
            delegated_amount: 0,
            close_authority: None.into(),
        }
        .pack_into_slice(&mut data);
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(address, Account { lamports, data, owner: spl_token::ID, executable: false, rent_epoch: 0 })
            .unwrap();
        address
    }

    pub fn balance(&self, token_account: &Pubkey) -> u64 {
        let account = self.svm.get_account(token_account).unwrap();
        spl_token::state::Account::unpack(&account.data).unwrap().amount
    }

    // -- feeds ---------------------------------------------------------------------------------------------------------

    /// Registers a feed on [`tokyo_source`] with its creator as source operator.
    pub fn try_register_feed(
        &mut self,
        creator: &Keypair,
        name: &str,
        tag: &str,
        spec_hash: [u8; 32],
        cadence_secs: u32,
        offset_secs: u32,
    ) -> TxResult {
        let operator = creator.pubkey();
        self.try_register_feed_with(creator, name, tag, spec_hash, cadence_secs, offset_secs, tokyo_source(), operator)
    }

    /// Registers a feed operating every hour.
    #[allow(clippy::too_many_arguments)] // one per instruction argument
    pub fn try_register_feed_with(
        &mut self,
        creator: &Keypair,
        name: &str,
        tag: &str,
        spec_hash: [u8; 32],
        cadence_secs: u32,
        offset_secs: u32,
        source: SourceLocatorParts,
        source_operator: Pubkey,
    ) -> TxResult {
        let args = (cadence_secs, offset_secs, ALL_HOURS);
        self.try_register_feed_with_hours(creator, name, tag, spec_hash, args, source, source_operator)
    }

    /// `register_feed` with every argument; `(cadence_secs, offset_secs, hours)` together.
    #[allow(clippy::too_many_arguments)] // one per instruction argument
    pub fn try_register_feed_with_hours(
        &mut self,
        creator: &Keypair,
        name: &str,
        tag: &str,
        spec_hash: [u8; 32],
        (cadence_secs, offset_secs, hours): (u32, u32, u32),
        source: SourceLocatorParts,
        source_operator: Pubkey,
    ) -> TxResult {
        let creator_token = self.token_account(&creator.pubkey(), 10_000);
        let accounts = oracle::accounts::RegisterFeed {
            creator: creator.pubkey(),
            config: config_address(),
            feed: feed_address(name),
            creator_token,
            stake_vault: stake_vault_address(&self.mint),
            token_program: spl_token::ID,
            system_program: anchor_lang::system_program::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let data = oracle::instruction::RegisterFeed {
            name: name.to_string(),
            tag: tag.to_string(),
            spec_hash,
            spec_uri: format!("https://parallax.example/v1/specs/{}", hex::encode(spec_hash)),
            cadence_secs,
            offset_secs,
            hours,
            source,
            source_operator,
        };
        self.send(&[ix(accounts, data)], creator, &[])
    }

    /// Registers a feed with the Tokyo spec and these operating hours, marked rewarded by the config authority;
    /// returns (feed, creator).
    pub fn feed_with_hours(
        &mut self,
        name: &str,
        cadence_secs: u32,
        offset_secs: u32,
        hours: u32,
    ) -> (Pubkey, Keypair) {
        let creator = self.funded();
        let operator = creator.pubkey();
        let args = (cadence_secs, offset_secs, hours);
        assert_ok(self.try_register_feed_with_hours(
            &creator,
            name,
            "tokyo",
            tokyo_spec_hash(),
            args,
            tokyo_source(),
            operator,
        ));
        let admin = self.admin.insecure_clone();
        assert_ok(self.set_feed_rewarded(&admin, feed_address(name), true));
        (feed_address(name), creator)
    }

    pub fn set_feed_hours(&mut self, authority: &Keypair, feed: Pubkey, hours: u32) -> TxResult {
        let accounts = oracle::accounts::SetFeedHours {
            config: config_address(),
            feed,
            authority: authority.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::SetFeedHours { hours })], authority, &[])
    }

    /// Registers a feed with the Tokyo spec, marked rewarded by the config authority; returns (feed, creator).
    pub fn feed(&mut self, name: &str, cadence_secs: u32, offset_secs: u32) -> (Pubkey, Keypair) {
        let creator = self.funded();
        assert_ok(self.try_register_feed(&creator, name, "tokyo", tokyo_spec_hash(), cadence_secs, offset_secs));
        let admin = self.admin.insecure_clone();
        assert_ok(self.set_feed_rewarded(&admin, feed_address(name), true));
        (feed_address(name), creator)
    }

    pub fn update_feed_spec(&mut self, authority: &Keypair, feed: Pubkey, spec_hash: [u8; 32]) -> TxResult {
        let accounts = oracle::accounts::UpdateFeedSpec {
            config: config_address(),
            feed,
            authority: authority.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let data = oracle::instruction::UpdateFeedSpec {
            spec_hash,
            spec_uri: format!("https://parallax.example/v1/specs/{}", hex::encode(spec_hash)),
        };
        self.send(&[ix(accounts, data)], authority, &[])
    }

    pub fn retire_feed(&mut self, authority: &Keypair, feed: Pubkey, destination: Pubkey) -> TxResult {
        let accounts = oracle::accounts::RetireFeed {
            config: config_address(),
            feed,
            destination,
            stake_vault: stake_vault_address(&self.mint),
            token_program: spl_token::ID,
            authority: authority.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::RetireFeed {})], authority, &[])
    }

    pub fn set_feed_source_operator(&mut self, authority: &Keypair, feed: Pubkey, operator: Pubkey) -> TxResult {
        let accounts = oracle::accounts::SetFeedSourceOperator {
            config: config_address(),
            feed,
            authority: authority.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::SetFeedSourceOperator { operator })], authority, &[])
    }

    pub fn try_set_feed_source(&mut self, operator: &Keypair, feed: Pubkey, source: SourceLocatorParts) -> TxResult {
        let accounts = oracle::accounts::SetFeedSource {
            config: config_address(),
            feed,
            operator: operator.pubkey(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::SetFeedSource { source })], operator, &[])
    }

    /// `sync_round_source` for `round` with `feed` as given, cranked by a fresh key.
    pub fn try_sync_round_source_with(&mut self, feed: Pubkey, round: Pubkey) -> TxResult {
        let accounts = oracle::accounts::SyncRoundSource {
            feed,
            round,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let cranker = self.funded();
        self.send(&[ix(accounts, oracle::instruction::SyncRoundSource {})], &cranker, &[])
    }

    pub fn try_sync_round_source(&mut self, round: Pubkey) -> TxResult {
        let feed = self.get::<Round>(&round).feed;
        self.try_sync_round_source_with(feed, round)
    }

    pub fn set_feed_spec_uri(&mut self, creator: &Keypair, feed: Pubkey, spec_uri: &str) -> TxResult {
        let accounts = oracle::accounts::SetFeedSpecUri {
            creator: creator.pubkey(),
            feed,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let data = oracle::instruction::SetFeedSpecUri { spec_uri: spec_uri.to_string() };
        self.send(&[ix(accounts, data)], creator, &[])
    }

    // -- verifiers -----------------------------------------------------------------------------------------------------

    pub fn try_register_verifier(&mut self, stake: u64) -> (TxResult, TestVerifier) {
        let authority = self.funded();
        let operator = self.funded();
        let token = self.token_account(&authority.pubkey(), 100_000);
        let address = verifier_address(&authority.pubkey());
        let accounts = oracle::accounts::RegisterVerifier {
            authority: authority.pubkey(),
            config: config_address(),
            verifier: address,
            authority_token: token,
            stake_vault: stake_vault_address(&self.mint),
            token_program: spl_token::ID,
            system_program: anchor_lang::system_program::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let data = oracle::instruction::RegisterVerifier { operator: operator.pubkey(), stake };
        let result = self.send(&[ix(accounts, data)], &authority, &[]);
        (result, TestVerifier { authority, operator, address, token })
    }

    /// A registered verifier with `stake`, approved by the config authority.
    pub fn approved_verifier(&mut self, stake: u64) -> TestVerifier {
        let (result, verifier) = self.try_register_verifier(stake);
        assert_ok(result);
        let admin = self.admin.insecure_clone();
        assert_ok(self.approve_verifier(&admin, verifier.address));
        verifier
    }

    pub fn verifier(&mut self) -> TestVerifier {
        self.approved_verifier(STAKE)
    }

    pub fn verifiers(&mut self, n: usize) -> Vec<TestVerifier> {
        (0..n).map(|_| self.verifier()).collect()
    }

    fn change_stake_accounts(&self, v: &TestVerifier) -> oracle::accounts::ChangeStake {
        oracle::accounts::ChangeStake {
            authority: v.authority.pubkey(),
            config: config_address(),
            verifier: v.address,
            authority_token: v.token,
            stake_vault: stake_vault_address(&self.mint),
            token_program: spl_token::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        }
    }

    pub fn add_stake(&mut self, v: &TestVerifier, amount: u64) -> TxResult {
        let accounts = self.change_stake_accounts(v);
        self.send(&[ix(accounts, oracle::instruction::AddStake { amount })], &v.authority, &[])
    }

    pub fn withdraw_stake(&mut self, v: &TestVerifier, amount: u64) -> TxResult {
        let accounts = self.change_stake_accounts(v);
        self.send(&[ix(accounts, oracle::instruction::WithdrawStake { amount })], &v.authority, &[])
    }

    pub fn set_operator(&mut self, v: &TestVerifier, operator: Pubkey) -> TxResult {
        let accounts = oracle::accounts::SetOperator {
            authority: v.authority.pubkey(),
            verifier: v.address,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::SetOperator { operator })], &v.authority, &[])
    }

    // -- rounds --------------------------------------------------------------------------------------------------------

    pub fn try_open_round(&mut self, feed: Pubkey, window_start: i64) -> TxResult {
        let payer = self.admin.insecure_clone();
        let accounts = oracle::accounts::OpenRound {
            payer: payer.pubkey(),
            config: config_address(),
            feed,
            round: round_address(&feed, window_start),
            system_program: anchor_lang::system_program::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::OpenRound { window_start })], &payer, &[])
    }

    pub fn open_round(&mut self, feed: Pubkey, window_start: i64) -> Pubkey {
        assert_ok(self.try_open_round(feed, window_start));
        round_address(&feed, window_start)
    }

    pub fn try_commit_with(
        &mut self,
        operator: &Keypair,
        verifier: Pubkey,
        round: Pubkey,
        commitment: [u8; 32],
    ) -> TxResult {
        let accounts = oracle::accounts::CommitReading {
            operator: operator.pubkey(),
            config: config_address(),
            verifier,
            round,
            commit: commit_address(&round, &verifier),
            system_program: anchor_lang::system_program::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::Commit { commitment })], operator, &[])
    }

    pub fn try_commit(&mut self, v: &TestVerifier, round: Pubkey, reading: &Reading) -> TxResult {
        let operator = v.operator.insecure_clone();
        self.try_commit_with(&operator, v.address, round, reading.commitment(&round, &v.address))
    }

    pub fn try_reveal_raw(&mut self, operator: &Keypair, verifier: Pubkey, round: Pubkey, r: RawReveal) -> TxResult {
        let accounts = oracle::accounts::RevealReading {
            operator: operator.pubkey(),
            verifier,
            round,
            commit: commit_address(&round, &verifier),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let data =
            oracle::instruction::Reveal { value: r.value, evidence_root: r.root, status: r.status, salt: r.salt };
        self.send(&[ix(accounts, data)], operator, &[])
    }

    pub fn try_reveal(&mut self, v: &TestVerifier, round: Pubkey, reading: &Reading) -> TxResult {
        let operator = v.operator.insecure_clone();
        self.try_reveal_raw(&operator, v.address, round, reading.raw())
    }

    /// Finalize with exactly these commit accounts as remaining accounts, in this order.
    pub fn try_finalize_with(&mut self, round: Pubkey, commits: &[Pubkey]) -> TxResult {
        let feed = self.get::<Round>(&round).feed;
        self.try_finalize_with_feed(round, feed, commits)
    }

    pub fn try_finalize_with_feed(&mut self, round: Pubkey, feed: Pubkey, commits: &[Pubkey]) -> TxResult {
        let accounts = oracle::accounts::Finalize {
            config: config_address(),
            pool: pool_address(),
            reward_vault: reward_vault_address(&self.mint),
            feed,
            round,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let mut instruction = ix(accounts, oracle::instruction::Finalize {});
        instruction.accounts.extend(commits.iter().map(|c| AccountMeta::new_readonly(*c, false)));
        let payer = self.admin.insecure_clone();
        self.send(&[instruction], &payer, &[])
    }

    /// Finalize with the revealed commits of `verifiers`, sorted as the program requires.
    pub fn try_finalize(&mut self, round: Pubkey, verifiers: &[&TestVerifier]) -> TxResult {
        let mut commits: Vec<Pubkey> = verifiers
            .iter()
            .map(|v| commit_address(&round, &v.address))
            .filter(|c| self.get::<Commit>(c).reveal.is_some())
            .collect();
        commits.sort();
        self.try_finalize_with(round, &commits)
    }

    pub fn try_close_commit(&mut self, round: Pubkey, verifier: Pubkey) -> TxResult {
        let commit = commit_address(&round, &verifier);
        let payer = self.get::<Commit>(&commit).payer;
        self.try_close_commit_with(round, commit, verifier, payer)
    }

    /// Close `commit`, passing `verifier` and `payer` as given.
    pub fn try_close_commit_with(
        &mut self,
        round: Pubkey,
        commit: Pubkey,
        verifier: Pubkey,
        payer: Pubkey,
    ) -> TxResult {
        let accounts = oracle::accounts::CloseCommit {
            config: config_address(),
            round,
            verifier,
            commit,
            payer,
            stake_vault: stake_vault_address(&self.mint),
            treasury: treasury_address(&self.mint),
            token_program: spl_token::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let cranker = self.admin.insecure_clone();
        self.send(&[ix(accounts, oracle::instruction::CloseCommit {})], &cranker, &[])
    }

    pub fn try_close_round(&mut self, round: Pubkey) -> TxResult {
        let payer = self.get::<Round>(&round).payer;
        self.try_close_round_with(round, payer)
    }

    pub fn try_close_round_with(&mut self, round: Pubkey, payer: Pubkey) -> TxResult {
        let accounts =
            oracle::accounts::CloseRound { round, payer, event_authority: ORACLE_EVENT_AUTHORITY, program: oracle::ID };
        let cranker = self.funded();
        self.send(&[ix(accounts, oracle::instruction::CloseRound {})], &cranker, &[])
    }

    /// Commits, reveals (`None`: commits but never reveals) and finalizes one round over `window_start`.
    /// Returns the round and its outcome.
    pub fn run_round(
        &mut self,
        feed: Pubkey,
        window_start: i64,
        verifiers: &[&TestVerifier],
        readings: &[Option<Reading>],
    ) -> (Pubkey, Outcome) {
        let round_address = self.open_round(feed, window_start);
        let round = self.get::<Round>(&round_address);
        self.warp_to(round.commit_start);
        for (v, reading) in verifiers.iter().zip(readings) {
            let committed = reading.unwrap_or(Reading::ok(0, [0; 32]));
            assert_ok(self.try_commit(v, round_address, &committed));
        }
        self.warp_to(round.commit_end);
        for (v, reading) in verifiers.iter().zip(readings) {
            if let Some(reading) = reading {
                assert_ok(self.try_reveal(v, round_address, reading));
            }
        }
        self.warp_to(round.reveal_end);
        assert_ok(self.try_finalize(round_address, verifiers));
        (round_address, self.get::<Round>(&round_address).outcome().unwrap())
    }

    // -- rewards -------------------------------------------------------------------------------------------------------

    pub fn deposit_rewards(&mut self, amount: u64) -> TxResult {
        let depositor = self.funded();
        let depositor_token = self.token_account(&depositor.pubkey(), amount);
        let accounts = oracle::accounts::DepositRewards {
            depositor: depositor.pubkey(),
            config: config_address(),
            depositor_token,
            reward_vault: reward_vault_address(&self.mint),
            token_program: spl_token::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        self.send(&[ix(accounts, oracle::instruction::DepositRewards { amount })], &depositor, &[])
    }

    pub fn claim_rewards(&mut self, v: &TestVerifier) -> TxResult {
        self.claim_rewards_to(v, v.token)
    }

    pub fn claim_rewards_to(&mut self, v: &TestVerifier, destination: Pubkey) -> TxResult {
        let accounts = oracle::accounts::ClaimRewards {
            authority: v.authority.pubkey(),
            config: config_address(),
            pool: pool_address(),
            verifier: v.address,
            reward_vault: reward_vault_address(&self.mint),
            destination,
            token_program: spl_token::ID,
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        };
        let authority = v.authority.insecure_clone();
        self.send(&[ix(accounts, oracle::instruction::ClaimRewards {})], &authority, &[])
    }
}
