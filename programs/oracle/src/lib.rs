//! Parallax oracle. Knows nothing about markets: feeds (a camera, a spec, a cadence), verifiers (staked identities),
//! one commit-reveal round per feed window, an hour-of-day histogram per feed, and a reward pool.

use anchor_lang::prelude::*;

pub mod constants;
pub mod error;
pub mod state;

declare_id!("CT5EgbVvsqW8djdcqxegf4PSXDZWs8AJ4NMrGiKwbbAa");

#[program]
pub mod oracle {}
