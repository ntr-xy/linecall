//! Feeds: anyone may register one by posting the bond; only its custodian (`Feed::custodian`) may change its spec or
//! operating hours, retire it or name its source operator, and only its source operator may change its source.

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount};

use super::vault;
use crate::constants::*;
use crate::error::OracleError;
use crate::events::{
    FeedHoursSet, FeedRegistered, FeedRetired, FeedSourceOperatorSet, FeedSourceUpdated, FeedSpecUpdated,
    FeedStatsEpochStarted,
};
use crate::schedule::{hours_fit_cadence, is_valid_hours};
use crate::state::{is_valid_tag, Config, Feed, FeedStatus, HourStats, SourceLocatorParts};

fn validate_source_operator(operator: &Pubkey) -> Result<()> {
    require!(*operator != Pubkey::default(), OracleError::InvalidSourceOperator);
    Ok(())
}

/// A valid mask that suits the feed's cadence (`schedule::hours_fit_cadence`).
fn validate_hours(hours: u32, cadence_secs: u32) -> Result<()> {
    require!(is_valid_hours(hours), OracleError::InvalidHours);
    require!(hours_fit_cadence(cadence_secs, hours), OracleError::HoursNeedHourlyCadence);
    Ok(())
}

fn validate_spec_uri(uri: &str) -> Result<()> {
    require!(!uri.is_empty() && uri.len() <= MAX_SPEC_URI, OracleError::InvalidSpecUri);
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
#[instruction(name: String)]
pub struct RegisterFeed<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(init, payer = creator, space = 8 + Feed::INIT_SPACE, seeds = [FEED_SEED, name.as_bytes()], bump)]
    pub feed: Account<'info, Feed>,
    #[account(mut, token::mint = config.mint, token::authority = creator)]
    pub creator_token: Account<'info, TokenAccount>,
    #[account(mut, seeds = [STAKE_VAULT_SEED, config.mint.as_ref()], bump = config.stake_vault_bump)]
    pub stake_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[allow(clippy::too_many_arguments)] // one per instruction argument
pub fn handle_register_feed(
    ctx: Context<RegisterFeed>,
    name: String,
    tag: String,
    spec_hash: [u8; 32],
    spec_uri: String,
    cadence_secs: u32,
    offset_secs: u32,
    hours: u32,
    source: SourceLocatorParts,
    source_operator: Pubkey,
) -> Result<()> {
    // The seed itself bounds the name at 32 bytes; an empty name is refused here.
    require!(!name.is_empty() && name.len() <= MAX_FEED_NAME, OracleError::InvalidFeedName);
    require!(is_valid_tag(&tag), OracleError::InvalidFeedTag);
    validate_spec_uri(&spec_uri)?;
    require!(cadence_secs > 0 && offset_secs < cadence_secs, OracleError::InvalidCadence);
    validate_hours(hours, cadence_secs)?;
    let source = source.checked()?;
    validate_source_operator(&source_operator)?;

    let params = ctx.accounts.config.params;
    if params.feed_bond > 0 {
        vault::deposit(
            &ctx.accounts.token_program,
            &ctx.accounts.creator_token,
            &ctx.accounts.stake_vault,
            &ctx.accounts.creator,
            params.feed_bond,
        )?;
    }
    let mut tag_bytes = [0u8; MAX_FEED_TAG];
    tag_bytes[..tag.len()].copy_from_slice(tag.as_bytes());
    let feed = &mut ctx.accounts.feed;
    feed.set_inner(Feed {
        creator: ctx.accounts.creator.key(),
        registered_at: Clock::get()?.unix_timestamp,
        bond: params.feed_bond,
        status: FeedStatus::Active,
        rewarded: false,
        spec_hash,
        spec_version: 1,
        cadence_secs,
        offset_secs,
        quorum: params.quorum,
        tolerance: params.tolerance,
        rounds_opened: 0,
        clean_rounds: 0,
        failures: 0,
        histogram: [HourStats::default(); HOURS_PER_DAY],
        tag: tag_bytes,
        tag_len: tag.len() as u8,
        bump: ctx.bumps.feed,
        source,
        source_operator,
        source_operator_appointer: ctx.accounts.creator.key(),
        hours,
        stats_epoch: 1,
        name: name.clone(),
        spec_uri: spec_uri.clone(),
    });
    emit_cpi!(FeedRegistered {
        feed: feed.key(),
        creator: feed.creator,
        name,
        tag,
        spec_hash,
        spec_uri,
        cadence_secs,
        offset_secs,
        bond: params.feed_bond,
        source,
        source_operator,
        hours,
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct UpdateFeedSpec<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub feed: Account<'info, Feed>,
    /// `Feed::custodian`: the creator, or the config authority once the feed is rewarded.
    #[account(address = feed.custodian(&config) @ OracleError::NotCustodian)]
    pub authority: Signer<'info>,
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetFeedSpecUri<'info> {
    pub creator: Signer<'info>,
    #[account(mut, has_one = creator @ OracleError::NotFeedCreator)]
    pub feed: Account<'info, Feed>,
}

/// A new spec is a new version, in a new stats epoch with its own history (`Feed::start_stats_epoch`). Rounds already
/// open keep the hash they snapshotted (and are not recorded when they settle).
pub fn handle_update_feed_spec(ctx: Context<UpdateFeedSpec>, spec_hash: [u8; 32], spec_uri: String) -> Result<()> {
    validate_spec_uri(&spec_uri)?;
    let feed = &mut ctx.accounts.feed;
    require!(spec_hash != feed.spec_hash, OracleError::SpecUnchanged);
    feed.spec_hash = spec_hash;
    feed.spec_version = feed.spec_version.checked_add(1).ok_or(OracleError::Overflow)?;
    feed.spec_uri = spec_uri.clone();
    feed.start_stats_epoch()?;
    emit_cpi!(FeedSpecUpdated { feed: feed.key(), spec_hash, spec_version: feed.spec_version, spec_uri });
    emit_cpi!(FeedStatsEpochStarted { feed: feed.key(), stats_epoch: feed.stats_epoch });
    Ok(())
}

/// Moves the spec's location (its bytes, and so its hash and version, are unchanged).
pub fn handle_set_feed_spec_uri(ctx: Context<SetFeedSpecUri>, spec_uri: String) -> Result<()> {
    validate_spec_uri(&spec_uri)?;
    let feed = &mut ctx.accounts.feed;
    feed.spec_uri = spec_uri.clone();
    emit_cpi!(FeedSpecUpdated {
        feed: feed.key(),
        spec_hash: feed.spec_hash,
        spec_version: feed.spec_version,
        spec_uri
    });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct RetireFeed<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub feed: Account<'info, Feed>,
    /// A token account of the feed's creator: the bond goes back to the creator whoever retires the feed.
    #[account(mut, token::mint = config.mint, token::authority = feed.creator)]
    pub destination: Account<'info, TokenAccount>,
    #[account(mut, seeds = [STAKE_VAULT_SEED, config.mint.as_ref()], bump = config.stake_vault_bump)]
    pub stake_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    /// `Feed::custodian`: the creator, or the config authority once the feed is rewarded.
    #[account(address = feed.custodian(&config) @ OracleError::NotCustodian)]
    pub authority: Signer<'info>,
}

/// Retires the feed: no new rounds; rounds already open still settle. The bond goes back to the creator.
pub fn handle_retire_feed(ctx: Context<RetireFeed>) -> Result<()> {
    let feed = &mut ctx.accounts.feed;
    require!(feed.status == FeedStatus::Active, OracleError::FeedNotActive);
    let bond = feed.bond;
    feed.status = FeedStatus::Retired;
    feed.bond = 0;
    if bond > 0 {
        vault::pay_out(
            &ctx.accounts.token_program,
            &ctx.accounts.stake_vault,
            &ctx.accounts.destination,
            &ctx.accounts.config,
            bond,
        )?;
    }
    emit_cpi!(FeedRetired { feed: ctx.accounts.feed.key(), bond_returned: bond });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetFeedHours<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub feed: Account<'info, Feed>,
    /// `Feed::custodian`: the creator, or the config authority once the feed is rewarded.
    #[account(address = feed.custodian(&config) @ OracleError::NotCustodian)]
    pub authority: Signer<'info>,
}

/// Sets an active feed's operating hours. Like a spec change it decides which windows run, so it is the custodian's:
/// removing an hour fails, for the markets following them, the windows in it that have no round yet (a market
/// rolls past such a window as a failed one, once it has started), so on a rewarded feed only the config authority
/// may. Like a spec change it starts a new stats epoch (`Feed::start_stats_epoch`): the history and the failure rate
/// start over, so taking an hour out during an outage cannot keep the outage out of the record, and trimming to the
/// good hours costs the history. A round already open still runs and settles, unrecorded; from now on `open_round`
/// refuses windows outside the new hours and rounds snapshot the next operating window under them.
pub fn handle_set_feed_hours(ctx: Context<SetFeedHours>, hours: u32) -> Result<()> {
    let feed = &mut ctx.accounts.feed;
    validate_hours(hours, feed.cadence_secs)?;
    require!(feed.status == FeedStatus::Active, OracleError::FeedNotActive);
    require!(hours != feed.hours, OracleError::HoursUnchanged);
    let previous = feed.hours;
    feed.hours = hours;
    feed.start_stats_epoch()?;
    emit_cpi!(FeedHoursSet { feed: feed.key(), previous, hours });
    emit_cpi!(FeedStatsEpochStarted { feed: feed.key(), stats_epoch: feed.stats_epoch });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetFeedSourceOperator<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub feed: Account<'info, Feed>,
    /// `Feed::custodian`: the creator, or the config authority once the feed is rewarded.
    #[account(address = feed.custodian(&config) @ OracleError::NotCustodian)]
    pub authority: Signer<'info>,
}

/// Names the key that may change the feed's source (the custodian may name itself).
pub fn handle_set_feed_source_operator(ctx: Context<SetFeedSourceOperator>, operator: Pubkey) -> Result<()> {
    validate_source_operator(&operator)?;
    let appointer = ctx.accounts.authority.key();
    let feed = &mut ctx.accounts.feed;
    let previous = feed.source_operator;
    feed.source_operator = operator;
    feed.source_operator_appointer = appointer;
    emit_cpi!(FeedSourceOperatorSet { feed: feed.key(), previous, operator, appointer });
    Ok(())
}

#[event_cpi]
#[derive(Accounts)]
pub struct SetFeedSource<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub feed: Account<'info, Feed>,
    /// The feed's source operator only, and only while the custodian (`Feed::custodian`) is who appointed it: the
    /// custodian controls the source by appointing the operator, and a change of custody retires the old one.
    #[account(
        address = feed.source_operator @ OracleError::NotSourceOperator,
        constraint = feed.source_operator_appointer == feed.custodian(&config) @ OracleError::StaleSourceOperator
    )]
    pub operator: Signer<'info>,
}

/// Points an active feed at a new stream. Rounds opened from now on snapshot it; a round opened before, still pending
/// and with its window not started, takes it through the permissionless `sync_round_source`. A round whose window
/// has started keeps its source: verifiers may already be reading it.
pub fn handle_set_feed_source(ctx: Context<SetFeedSource>, source: SourceLocatorParts) -> Result<()> {
    let source = source.checked()?;
    let feed = &mut ctx.accounts.feed;
    require!(feed.status == FeedStatus::Active, OracleError::FeedNotActive);
    require!(source != feed.source, OracleError::SourceUnchanged);
    let previous = feed.source;
    feed.source = source;
    emit_cpi!(FeedSourceUpdated { feed: feed.key(), previous, source });
    Ok(())
}
