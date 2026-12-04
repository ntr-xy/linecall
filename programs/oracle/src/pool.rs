//! Reward allocation, per round.
//!
//! The reward vault holds tokens allocated to verifiers (`RewardPool::allocated`, owed but not yet claimed) and the
//! unallocated rest: market fees and deposits.
//! - **Allocate.** When a round of a *rewarded* feed (`Feed::rewarded`, set by the config authority) finalizes
//!   **Final**, `allocation_bps` of the unallocated balance (rounded down) is split equally between its agreeing
//!   reveals; the per-reveal amount is stored on the round, and the rest stays unallocated. So a deposit is paid out
//!   over many Final rounds, and no single round (however quickly it follows a deposit) takes more than
//!   `allocation_bps` of it. Failed rounds, and rounds of feeds that are not rewarded, allocate nothing.
//! - **Credit.** Closing an agreeing commit adds its round's per-reveal amount to the verifier's `pending_rewards`.
//!   What a verifier gets depends only on the rounds it agreed in, never on closing order.
//! - **Claim.** Pays `pending_rewards`.
//!
//! So the vault always holds at least `allocated`, and payouts + vault balance = everything that came in.
//! Slashed stake does not come here: it goes to the treasury.

use crate::constants::BPS;
use crate::state::{RewardPool, Verifier};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Overflow;

impl RewardPool {
    /// Allocates `allocation_bps` of the vault's unallocated balance equally to `agreeing` reveals (≥ 1); returns the
    /// amount per reveal.
    pub fn allocate(&mut self, vault_balance: u64, agreeing: u64, allocation_bps: u16) -> Result<u64, Overflow> {
        let unallocated = vault_balance.checked_sub(self.allocated).ok_or(Overflow)?;
        let budget = (unallocated as u128 * allocation_bps.min(BPS as u16) as u128 / BPS as u128) as u64;
        let each = budget.checked_div(agreeing).ok_or(Overflow)?;
        self.allocated = self.allocated.checked_add(each * agreeing).ok_or(Overflow)?;
        Ok(each)
    }

    /// Pays the verifier's pending rewards; returns the amount to transfer.
    pub fn pay(&mut self, verifier: &mut Verifier) -> Result<u64, Overflow> {
        let amount = verifier.pending_rewards;
        self.allocated = self.allocated.checked_sub(amount).ok_or(Overflow)?;
        self.claimed = self.claimed.checked_add(amount).ok_or(Overflow)?;
        verifier.pending_rewards = 0;
        verifier.claimed = verifier.claimed.checked_add(amount).ok_or(Overflow)?;
        Ok(amount)
    }
}

impl Verifier {
    /// Credits what one agreeing reveal earned.
    pub fn credit(&mut self, amount: u64) -> Result<(), Overflow> {
        self.pending_rewards = self.pending_rewards.checked_add(amount).ok_or(Overflow)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::VerifierStatus;
    use anchor_lang::prelude::Pubkey;

    fn verifier() -> Verifier {
        Verifier {
            authority: Pubkey::default(),
            operator: Pubkey::default(),
            status: VerifierStatus::Approved,
            stake: 0,
            exposure: 0,
            open_commits: 0,
            rounds_served: 0,
            agreements: 0,
            slashes: 0,
            slashed: 0,
            pending_rewards: 0,
            claimed: 0,
            bump: 0,
        }
    }

    #[test]
    fn whole_allocation_splits_everything_unallocated() {
        let mut pool = RewardPool { allocated: 0, claimed: 0, bump: 0 };
        let (mut a, mut b, mut c) = (verifier(), verifier(), verifier());
        let mut vault = 100u64;
        let mut deposited = 100u64;

        // Round 1: three agree. 100 / 3 = 33 each, 1 left over.
        let r1 = pool.allocate(vault, 3, 10_000).unwrap();
        assert_eq!((r1, pool.allocated), (33, 99));
        // Deposits arrive; round 2 (A and B agree) takes the leftover and them: (1 + 50) / 2 = 25, 1 left.
        vault += 50;
        deposited += 50;
        let r2 = pool.allocate(vault, 2, 10_000).unwrap();
        assert_eq!((r2, pool.allocated), (25, 149));

        // Credits in any order; claims pay exactly what was allocated.
        b.credit(r2).unwrap();
        c.credit(r1).unwrap();
        a.credit(r2).unwrap();
        a.credit(r1).unwrap();
        b.credit(r1).unwrap();
        let mut paid = 0;
        for v in [&mut a, &mut b, &mut c] {
            let amount = pool.pay(v).unwrap();
            vault -= amount;
            paid += amount;
        }
        assert_eq!((a.claimed, b.claimed, c.claimed), (58, 58, 33));
        assert_eq!((pool.allocated, vault), (0, 1));
        assert_eq!(paid + vault, deposited);
        assert_eq!(pool.pay(&mut a).unwrap(), 0);
    }

    #[test]
    fn a_deposit_spreads_over_successive_rounds() {
        let mut pool = RewardPool { allocated: 0, claimed: 0, bump: 0 };
        let vault = 10_000u64;
        // 10% of what is unallocated each time, split between two agreeing reveals.
        let each: Vec<u64> = (0..4).map(|_| pool.allocate(vault, 2, 1_000).unwrap()).collect();
        assert_eq!(each, vec![500, 450, 405, 364]);
        assert_eq!(pool.allocated, 2 * (500 + 450 + 405 + 364));
        assert!(pool.allocated <= vault);
    }
}
