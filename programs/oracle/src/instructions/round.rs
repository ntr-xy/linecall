//! The round lifecycle: open → commit → reveal → finalize → close commits → close round. All permissionless;
//! commits and reveals are signed by the verifier's operator.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};
use parallax_core::commitment::{commitment, InvalidReveal, Reveal};
use parallax_core::status::ReadingStatus;

use super::vault;
use crate::consensus::{self, Settlement};
use crate::constants::*;
use crate::error::OracleError;
use crate::events::{
    CommitRevealed, CommitSettled, Committed, RoundClosed, RoundFinalized, RoundOpened, RoundSourceSynced,
};
use crate::state::{
    round_address, window_creatable, Commit, Config, FailReason, Feed, FeedStatus, Outcome, OutcomeRecord, Phase,
    Revealed, RewardPool, Round, Verifier, VerifierStatus,
};

fn now() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

fn checked(sum: Option<i64>) -> Result<i64> {
    sum.ok_or_else(|| error!(OracleError::Overflow))
}

// ---------------------------------------------------------------------------------------------------------------------

#[event_cpi]
#[derive(Accounts)]
#[instruction(window_start: i64)]
pub struct OpenRound<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub feed: Account<'info, Feed>,
    #[account(
        init,
        payer = payer,
        space = 8 + Round::INIT_SPACE,
        seeds = [ROUND_SEED, feed.key().as_ref(), &window_start.to_le_bytes()],
        bump
    )]
    pub round: Account<'info, Round>,
    pub system_program: Program<'info, System>,
}

/// Creates the round for one window on the feed's cadence and in its operating hours (a missed window or a retired
/// feed's included): not before the feed was registered, at most `max_open_lead_secs` ahead, and while the window is
/// creatable (less than `OPEN_HORIZON_SECS` after it started). Snapshots the spec hash, source, stats epoch, quorum,
/// tolerance, penalty, retention, phase deadlines and the feed's next operating window. See `Round` for what a missing
/// round means at each point in time.
pub fn handle_open_round(ctx: Context<OpenRound>, window_start: i64) -> Result<()> {
    let feed = &mut ctx.accounts.feed;
    let params = ctx.accounts.config.params;
    require!(feed.is_aligned(window_start), OracleError::WindowNotAligned);
    require!(feed.is_operating(window_start), OracleError::WindowOutsideHours);
    require!(window_start >= feed.registered_at, OracleError::WindowBeforeFeed);
    let now = now()?;
    require!(window_start - now <= params.max_open_lead_secs as i64, OracleError::WindowTooFar);
    require!(window_creatable(window_start, now), OracleError::WindowExpired);

    let phases = params.phases;
    let commit_start = checked(window_start.checked_add(phases.observe_secs as i64))?;
    let commit_end = checked(commit_start.checked_add(phases.commit_secs as i64))?;
    let reveal_end = checked(commit_end.checked_add(phases.reveal_secs as i64))?;
    let next_window_start = feed.next_operating_window_after(window_start)?;
    let not_opened = now >= window_start || feed.status == FeedStatus::Retired;
    let outcome = if not_opened { Outcome::Failed { reason: FailReason::NotOpened } } else { Outcome::Pending };

    ctx.accounts.round.set_inner(Round {
        feed: feed.key(),
        window_start,
        next_window_start,
        spec_hash: feed.spec_hash,
        spec_version: feed.spec_version,
        quorum: feed.quorum,
        tolerance: feed.tolerance,
        slash_amount: params.slash_amount,
        round_retention_secs: params.round_retention_secs,
        commit_start,
        commit_end,
        reveal_end,
        commit_count: 0,
        reveal_count: 0,
        settled_count: 0,
        payer: ctx.accounts.payer.key(),
        bump: ctx.bumps.round,
        settled_at: if not_opened { now } else { 0 },
        reward_per_agreeing: 0,
        result: OutcomeRecord::from(outcome),
        source: feed.source,
        stats_epoch: feed.stats_epoch,
    });
    // A missed window of an active feed is a failed window for anything following the feed (markets roll over it),
    // so it counts in the feed's failure rate. Only operating windows get here, so only they count. A retired feed's
    // windows are not the feed failing.
    let recorded = not_opened && feed.status == FeedStatus::Active;
    if recorded {
        feed.record_failure(window_start)?;
    }
    feed.rounds_opened = feed.rounds_opened.checked_add(1).ok_or(OracleError::Overflow)?;
    let round = ctx.accounts.round.key();
    emit_cpi!(RoundOpened {
        round,
        feed: feed.key(),
        window_start,
        spec_hash: feed.spec_hash,
        commit_start,
        commit_end,
        reveal_end,
        source: feed.source,
    });
    if not_opened {
        emit_cpi!(RoundFinalized {
            round,
            feed: feed.key(),
            window_start,
            outcome,
            reveal_count: 0,
            agreeing: 0,
            reward_per_agreeing: 0,
            recorded,
        });
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------------

#[event_cpi]
#[derive(Accounts)]
pub struct SyncRoundSource<'info> {
    #[account(address = round.feed @ OracleError::WrongFeed)]
    pub feed: Account<'info, Feed>,
    #[account(mut, address = round_address(&feed.key(), round.window_start) @ OracleError::NotCanonicalRound)]
    pub round: Account<'info, Round>,
}

/// Copies the feed's current source onto a round opened before the feed's source last changed. Permissionless: the
/// round must still be pending with its window not started (from the window start verifiers may be reading it), of
/// the feed's current spec (a source is chosen for a spec's view), and out of sync (an in-sync round is an error, so
/// a crank sees it has nothing to do).
pub fn handle_sync_round_source(ctx: Context<SyncRoundSource>) -> Result<()> {
    let feed = &ctx.accounts.feed;
    let round = &mut ctx.accounts.round;
    require!(round.outcome()? == Outcome::Pending, OracleError::RoundAlreadySettled);
    require!(now()? < round.window_start, OracleError::WindowStarted);
    require!(round.spec_hash == feed.spec_hash, OracleError::RoundSpecOutdated);
    require!(round.source != feed.source, OracleError::RoundSourceInSync);
    let previous = round.source;
    round.source = feed.source;
    emit_cpi!(RoundSourceSynced { round: round.key(), feed: feed.key(), previous, source: feed.source });
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------------

#[event_cpi]
#[derive(Accounts)]
pub struct CommitReading<'info> {
    #[account(mut)]
    pub operator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, constraint = verifier.operator == operator.key() @ OracleError::NotOperator)]
    pub verifier: Account<'info, Verifier>,
    #[account(mut)]
    pub round: Account<'info, Round>,
    #[account(
        init,
        payer = operator,
        space = 8 + Commit::INIT_SPACE,
        seeds = [COMMIT_SEED, round.key().as_ref(), verifier.key().as_ref()],
        bump
    )]
    pub commit: Account<'info, Commit>,
    pub system_program: Program<'info, System>,
}

/// Commits an approved verifier whose stake covers `min_stake` plus its exposure including this round's penalty.
pub fn handle_commit(ctx: Context<CommitReading>, commitment: [u8; 32]) -> Result<()> {
    let round = &mut ctx.accounts.round;
    require!(round.phase(now()?)? == Phase::Commit, OracleError::NotCommitPhase);
    require!(round.commit_count < MAX_COMMITS, OracleError::RoundFull);
    let verifier = &mut ctx.accounts.verifier;
    require!(verifier.status == VerifierStatus::Approved, OracleError::VerifierNotApproved);
    let exposure = verifier.exposure.checked_add(round.slash_amount).ok_or(OracleError::Overflow)?;
    let floor = Verifier::commit_floor(ctx.accounts.config.params.min_stake, exposure);
    require!(verifier.stake as u128 >= floor, OracleError::VerifierInactive);

    round.commit_count += 1;
    verifier.exposure = exposure;
    verifier.open_commits = verifier.open_commits.checked_add(1).ok_or(OracleError::Overflow)?;
    ctx.accounts.commit.set_inner(Commit {
        round: round.key(),
        verifier: verifier.key(),
        payer: ctx.accounts.operator.key(),
        commitment,
        bump: ctx.bumps.commit,
        reveal: None,
    });
    emit_cpi!(Committed { round: round.key(), verifier: verifier.key(), commitment });
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------------

#[event_cpi]
#[derive(Accounts)]
pub struct RevealReading<'info> {
    pub operator: Signer<'info>,
    #[account(constraint = verifier.operator == operator.key() @ OracleError::NotOperator)]
    pub verifier: Account<'info, Verifier>,
    #[account(mut)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [COMMIT_SEED, round.key().as_ref(), verifier.key().as_ref()], bump = commit.bump)]
    pub commit: Account<'info, Commit>,
}

/// Opens a commitment. The commitment is recomputed with `parallax_core::commitment` over this round's and this
/// verifier's addresses; `Reveal::new` refuses a value on a non-ok status.
pub fn handle_reveal(
    ctx: Context<RevealReading>,
    value: u64,
    evidence_root: [u8; 32],
    status: u8,
    salt: [u8; 32],
) -> Result<()> {
    let round = &mut ctx.accounts.round;
    require!(round.phase(now()?)? == Phase::Reveal, OracleError::NotRevealPhase);
    let commit = &mut ctx.accounts.commit;
    require!(commit.reveal.is_none(), OracleError::AlreadyRevealed);

    let status = ReadingStatus::try_from(status).map_err(|_| error!(OracleError::UnknownStatus))?;
    // `Reveal::new` owns what a reveal may be: only footage-derived statuses (a verifier that could not fetch the
    // window abstains, and one that committed such a status anyway stays unrevealed, like silence), and value 0
    // unless ok. Refused before the commitment is checked.
    let opened = Reveal::new(value, evidence_root, status).map_err(|e| match e {
        InvalidReveal::NotCommittable { .. } => error!(OracleError::StatusNotCommittable),
        InvalidReveal::ValueWithoutOk { .. } => error!(OracleError::ValueWithoutOk),
    })?;
    let expected = commitment(&round.key().to_bytes(), &ctx.accounts.verifier.key().to_bytes(), &opened, &salt);
    require!(expected == commit.commitment, OracleError::CommitmentMismatch);

    commit.reveal = Some(Revealed { value, evidence_root, status: status.code() });
    round.reveal_count += 1;
    emit_cpi!(CommitRevealed {
        round: round.key(),
        verifier: ctx.accounts.verifier.key(),
        value,
        evidence_root,
        status: status.code(),
    });
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------------

#[event_cpi]
#[derive(Accounts)]
pub struct Finalize<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [POOL_SEED], bump = pool.bump)]
    pub pool: Account<'info, RewardPool>,
    #[account(seeds = [REWARD_VAULT_SEED, config.mint.as_ref()], bump = config.reward_vault_bump)]
    pub reward_vault: Account<'info, TokenAccount>,
    #[account(mut, address = round.feed @ OracleError::WrongFeed)]
    pub feed: Account<'info, Feed>,
    #[account(mut)]
    pub round: Account<'info, Round>,
}

/// Settles the round from all of its reveals, passed as remaining accounts (every revealed commit of the round, in
/// strictly ascending address order). A Final round of a rewarded feed is allocated `allocation_bps` of the reward
/// vault's unallocated balance, split equally between its agreeing reveals (see `crate::pool`). If the round was
/// opened in the feed's current stats epoch (`Feed::records_epoch`) it is recorded in the feed's statistics and
/// hour-of-day histogram.
pub fn handle_finalize(ctx: Context<Finalize>) -> Result<()> {
    let now = now()?;
    let round = &mut ctx.accounts.round;
    require!(round.phase(now)? == Phase::Settling, OracleError::NotSettlingPhase);
    let commits = ctx.remaining_accounts;
    require!(commits.len() == round.reveal_count as usize, OracleError::RevealCountMismatch);

    let mut reveals = Vec::with_capacity(commits.len());
    for (i, info) in commits.iter().enumerate() {
        require!(i == 0 || commits[i - 1].key() < info.key(), OracleError::CommitsNotAscending);
        require!(info.owner == &crate::ID, OracleError::NotARevealedCommit);
        let commit = Commit::try_deserialize(&mut &info.try_borrow_data()?[..])?;
        require!(commit.round == round.key(), OracleError::NotARevealedCommit);
        reveals.push(commit.reveal.ok_or(OracleError::NotARevealedCommit)?);
    }

    let (outcome, agreeing) = consensus::tally(&reveals, round.quorum, &round.tolerance);
    let feed = &mut ctx.accounts.feed;
    let recorded = feed.records_epoch(round.stats_epoch);
    let reward_per_agreeing = match outcome {
        Outcome::Final { value, .. } => {
            if recorded {
                feed.record_value(round.window_start, value)?;
            }
            if feed.rewarded {
                let bps = ctx.accounts.config.params.allocation_bps;
                ctx.accounts.pool.allocate(ctx.accounts.reward_vault.amount, agreeing as u64, bps)?
            } else {
                0
            }
        }
        Outcome::Failed { .. } => {
            if recorded {
                feed.record_failure(round.window_start)?;
            }
            0
        }
        Outcome::Pending => unreachable!("tally always decides"),
    };
    round.reward_per_agreeing = reward_per_agreeing;
    round.result = outcome.into();
    round.settled_at = now;
    emit_cpi!(RoundFinalized {
        round: round.key(),
        feed: feed.key(),
        window_start: round.window_start,
        outcome,
        reveal_count: round.reveal_count,
        agreeing: agreeing as u16,
        reward_per_agreeing,
        recorded,
    });
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------------

#[event_cpi]
#[derive(Accounts)]
pub struct CloseCommit<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub round: Account<'info, Round>,
    #[account(mut, address = commit.verifier @ OracleError::WrongVerifier)]
    pub verifier: Account<'info, Verifier>,
    #[account(mut, close = payer, has_one = round, has_one = payer @ OracleError::WrongPayer)]
    pub commit: Account<'info, Commit>,
    /// CHECK: receives the commit's rent; must be the commit's payer (`has_one` above).
    #[account(mut)]
    pub payer: UncheckedAccount<'info>,
    #[account(mut, seeds = [STAKE_VAULT_SEED, config.mint.as_ref()], bump = config.stake_vault_bump)]
    pub stake_vault: Account<'info, TokenAccount>,
    #[account(mut, seeds = [TREASURY_SEED, config.mint.as_ref()], bump = config.treasury_bump)]
    pub treasury: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

/// Settles one commit against its settled round (see `consensus::settle`) and closes it, returning the rent to
/// whoever paid it. An agreeing commit credits its verifier the round's `reward_per_agreeing`; a penalty moves the
/// round's `slash_amount` (at most the remaining stake) to the treasury. Either way the round's penalty leaves the
/// verifier's exposure.
pub fn handle_close_commit(ctx: Context<CloseCommit>) -> Result<()> {
    let round = &mut ctx.accounts.round;
    require!(round.is_settled()?, OracleError::RoundNotSettled);
    let outcome = round.outcome()?;
    let settlement = consensus::settle(&outcome, &round.tolerance, ctx.accounts.commit.reveal.as_ref());

    let verifier = &mut ctx.accounts.verifier;
    let (mut reward, mut slashed) = (0, 0);
    match settlement {
        Settlement::Reward => {
            reward = round.reward_per_agreeing;
            verifier.credit(reward)?;
            verifier.agreements = verifier.agreements.checked_add(1).ok_or(OracleError::Overflow)?;
        }
        Settlement::Penalty => {
            slashed = round.slash_amount.min(verifier.stake);
            verifier.stake -= slashed;
            verifier.slashes = verifier.slashes.checked_add(1).ok_or(OracleError::Overflow)?;
            verifier.slashed = verifier.slashed.checked_add(slashed).ok_or(OracleError::Overflow)?;
        }
        Settlement::Nothing => {}
    }
    verifier.exposure -= round.slash_amount;
    verifier.open_commits -= 1;
    verifier.rounds_served = verifier.rounds_served.checked_add(1).ok_or(OracleError::Overflow)?;
    round.settled_count += 1;

    if slashed > 0 {
        vault::pay_out(
            &ctx.accounts.token_program,
            &ctx.accounts.stake_vault,
            &ctx.accounts.treasury,
            &ctx.accounts.config,
            slashed,
        )?;
    }
    emit_cpi!(CommitSettled {
        round: ctx.accounts.round.key(),
        verifier: ctx.accounts.verifier.key(),
        agreed: settlement == Settlement::Reward,
        reward,
        slashed,
        penalized: settlement == Settlement::Penalty,
    });
    Ok(())
}

// ---------------------------------------------------------------------------------------------------------------------

#[event_cpi]
#[derive(Accounts)]
pub struct CloseRound<'info> {
    #[account(mut, close = payer, has_one = payer @ OracleError::WrongPayer)]
    pub round: Account<'info, Round>,
    /// CHECK: receives the round's rent; must be the round's payer (`has_one` above).
    #[account(mut)]
    pub payer: UncheckedAccount<'info>,
}

/// Closes a settled round once all of its commits are closed and `Round::retained_until` has passed.
pub fn handle_close_round(ctx: Context<CloseRound>) -> Result<()> {
    let round = &ctx.accounts.round;
    require!(round.is_settled()?, OracleError::RoundNotSettled);
    require!(round.settled_count == round.commit_count, OracleError::CommitsOpen);
    let retained_until = checked(round.retained_until())?;
    require!(now()? >= retained_until, OracleError::RetentionNotOver);
    emit_cpi!(RoundClosed { round: round.key() });
    Ok(())
}
