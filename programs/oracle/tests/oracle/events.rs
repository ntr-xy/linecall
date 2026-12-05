//! How events travel: as self-CPIs signed by the event authority (`emit_cpi!`), read from inner instructions.

use anchor_lang::error::ErrorCode;
use anchor_lang::event::EVENT_IX_TAG_LE;
use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::Event;
use litesvm::types::TransactionMetadata;
use oracle::error::OracleError;
use oracle::events::AuthorityProposed;
use oracle::state::*;
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::{InstructionError, TransactionError};

use crate::common::*;

/// SPL Memo, which LiteSVM loads: each instruction logs its memo.
const MEMO: Pubkey = anchor_lang::pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

fn propose_authority_ix(authority: &Keypair, proposed: Pubkey) -> Instruction {
    let accounts = oracle::accounts::ConfigAuthority {
        authority: authority.pubkey(),
        config: config_address(),
        event_authority: ORACLE_EVENT_AUTHORITY,
        program: oracle::ID,
    };
    ix(accounts, oracle::instruction::ProposeAuthority { new_authority: Some(proposed) })
}

fn recorded(env: &Env, meta: &TransactionMetadata) -> Vec<AuthorityProposed> {
    inner_events::<AuthorityProposed>(env.account_keys(meta), meta)
}

/// `authority` proposes `successor`, then `stranger` updates the config, which fails the transaction.
fn propose_then_fail(env: &mut Env, authority: &Keypair, successor: &Keypair, stranger: &Keypair) -> TxResult {
    let refused_update = ix(
        oracle::accounts::ConfigAuthority {
            authority: stranger.pubkey(),
            config: config_address(),
            event_authority: ORACLE_EVENT_AUTHORITY,
            program: oracle::ID,
        },
        oracle::instruction::UpdateConfig { params: PARAMS },
    );
    env.send(&[propose_authority_ix(authority, successor.pubkey()), refused_update], authority, &[stranger])
}

/// A failing instruction records no event. A failed transaction changes nothing, yet its inner instructions still
/// record the self-CPIs of the instructions that succeeded before the one that failed: being in a failed transaction
/// does not keep an event out of its inner instructions, so a reader takes events from successful transactions only.
#[test]
fn a_failed_transaction_changes_nothing_though_its_inner_instructions_keep_earlier_events() {
    let mut env = Env::new(PARAMS);
    let admin = env.admin.insecure_clone();
    let successor = env.funded();
    let stranger = env.funded();

    let refused = env.send(&[propose_authority_ix(&stranger, stranger.pubkey())], &stranger, &[]);
    assert_err(refused.clone(), OracleError::NotConfigAuthority);
    assert!(recorded(&env, &refused.unwrap_err().meta).is_empty());

    let failed = propose_then_fail(&mut env, &admin, &successor, &stranger);
    assert_err(failed.clone(), OracleError::NotConfigAuthority);
    let failed = failed.unwrap_err();
    assert!(matches!(failed.err, TransactionError::InstructionError(1, _)), "{:?}", failed.err);
    assert_eq!(env.get::<Config>(&config_address()).pending_authority, None);
    let events = recorded(&env, &failed.meta);
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].proposed, Some(successor.pubkey()));
}

/// `Env::events` reads successful transactions only: given a failed one, even one whose inner instructions hold an
/// event, it panics rather than return what never took effect.
#[test]
#[should_panic(expected = "events of a failed transaction")]
fn env_events_refuses_a_failed_transaction() {
    let mut env = Env::new(PARAMS);
    let admin = env.admin.insecure_clone();
    let (successor, stranger) = (env.funded(), env.funded());
    let failed = propose_then_fail(&mut env, &admin, &successor, &stranger).unwrap_err();
    assert_eq!(recorded(&env, &failed.meta).len(), 1);
    env.events::<AuthorityProposed>(&failed.meta);
}

/// Logs are cut at the runtime's byte limit, so whatever a transaction logs first can push a program's log events out
/// of them. Inner instructions are not cut: the event is still there when the logs were cut before the oracle ran.
#[test]
fn log_padding_before_an_instruction_does_not_lose_its_event() {
    let mut env = Env::new(PARAMS);
    let admin = env.admin.insecure_clone();
    let successor = env.funded();
    // 60 memos log about 14 kB, past the 10 kB limit; with the oracle's instruction and its self-CPI the transaction
    // stays within the 64-instruction trace.
    let mut ixs: Vec<Instruction> =
        (0..60).map(|_| Instruction { program_id: MEMO, accounts: vec![], data: b"padding".to_vec() }).collect();
    ixs.push(propose_authority_ix(&admin, successor.pubkey()));

    let meta = assert_ok(env.send(&ixs, &admin, &[]));
    // Cut during the memos: from there on only lines that fit what is left of the limit are kept.
    let cut = meta.logs.iter().position(|l| l == "Log truncated").expect("the logs were cut");
    let oracle = oracle::ID.to_string();
    assert!(meta.logs[..cut].iter().all(|l| !l.contains(&oracle)), "cut before the oracle's instruction");
    let event = env.one::<AuthorityProposed>(&meta);
    assert_eq!((event.authority, event.proposed), (admin.pubkey(), Some(successor.pubkey())));
}

/// An instruction cannot run without its event: the self-CPI needs this program among the instruction's accounts and
/// the event authority's signature, which only this program can give. Nor can anyone else make an event: called
/// directly, the event instruction is refused.
#[test]
fn events_can_be_neither_skipped_nor_forged() {
    let mut env = Env::new(PARAMS);
    let admin = env.admin.insecure_clone();
    let successor = env.funded();

    let mut not_this_program = propose_authority_ix(&admin, successor.pubkey());
    not_this_program.accounts.last_mut().unwrap().pubkey = anchor_lang::system_program::ID;
    let failed = env.send(&[not_this_program], &admin, &[]).unwrap_err();
    assert_eq!(failed.err, TransactionError::InstructionError(0, InstructionError::MissingAccount));

    let mut other_authority = propose_authority_ix(&admin, successor.pubkey());
    let len = other_authority.accounts.len();
    other_authority.accounts[len - 2].pubkey = Pubkey::new_unique();
    assert_anchor_err(env.send(&[other_authority], &admin, &[]), ErrorCode::ConstraintAddress);
    assert_eq!(env.get::<Config>(&config_address()).pending_authority, None);

    let event = AuthorityProposed { authority: admin.pubkey(), proposed: Some(successor.pubkey()) };
    let forged = Instruction {
        program_id: oracle::ID,
        accounts: vec![AccountMeta::new_readonly(ORACLE_EVENT_AUTHORITY, false)],
        data: [EVENT_IX_TAG_LE, &event.data()].concat(),
    };
    assert_anchor_err(env.send(&[forged], &admin, &[]), ErrorCode::ConstraintSigner);
}
