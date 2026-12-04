//! Reward-per-share accounting for the reward pool.
//!
//! - **Fold.** Tokens in the reward vault beyond `accounted` are new. Folding adds
//!   `new · ACC_SCALE / total_shares` to `acc_per_share` and marks them accounted. While `total_shares` is 0 nothing
//!   is folded: the tokens stay unallocated until the first shares exist, then go to those shares. The rounding
//!   remainder of each fold (under one token unit in total) stays in the vault, unclaimable.
//! - **Mint.** Finalize folds first, then adds the round's agreeing reveals to `total_shares` and records
//!   `acc_per_share` in the round. A share therefore earns everything folded after its round finalized, whenever its
//!   commit is closed, so closing order cannot move rewards between verifiers.
//! - **Credit.** Closing an agreeing commit adds one share to its verifier with `reward_debt += acc_at_settle`.
//! - **Claim.** Folds, then pays `⌊(shares · acc_per_share − reward_debt) / ACC_SCALE⌋` and adds the paid amount
//!   (scaled) to `reward_debt`.
//!
//! Every function folds before `total_shares` changes, so a token is always split over the shares that existed
//! when it was folded in.

use crate::state::{RewardPool, Verifier};

/// Fixed-point scale of `acc_per_share`.
pub const ACC_SCALE: u128 = 1_000_000_000_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Overflow;

impl RewardPool {
    /// Folds the vault's unaccounted tokens into `acc_per_share` (no-op without shares).
    pub fn fold(&mut self, vault_balance: u64) -> Result<(), Overflow> {
        if self.total_shares == 0 {
            return Ok(());
        }
        // Tokens only leave the vault by claims, which reduce `accounted` by the same amount.
        let new = vault_balance.checked_sub(self.accounted).ok_or(Overflow)?;
        let step = (new as u128).checked_mul(ACC_SCALE).ok_or(Overflow)? / self.total_shares as u128;
        self.acc_per_share = self.acc_per_share.checked_add(step).ok_or(Overflow)?;
        self.accounted = vault_balance;
        Ok(())
    }

    /// Mints `shares` for a round that just settled, after folding; returns the accumulator to record in the round.
    pub fn mint(&mut self, vault_balance: u64, shares: u64) -> Result<u128, Overflow> {
        self.fold(vault_balance)?;
        self.total_shares = self.total_shares.checked_add(shares).ok_or(Overflow)?;
        Ok(self.acc_per_share)
    }

    /// Pays out what `verifier` is owed: folds, then returns the amount to transfer (0 if nothing is owed yet).
    pub fn claim(&mut self, vault_balance: u64, verifier: &mut Verifier) -> Result<u64, Overflow> {
        self.fold(vault_balance)?;
        let earned = (verifier.shares as u128).checked_mul(self.acc_per_share).ok_or(Overflow)?;
        let owed = earned.checked_sub(verifier.reward_debt).ok_or(Overflow)?;
        let amount = u64::try_from(owed / ACC_SCALE).map_err(|_| Overflow)?;
        verifier.reward_debt = verifier.reward_debt.checked_add(amount as u128 * ACC_SCALE).ok_or(Overflow)?;
        verifier.claimed = verifier.claimed.checked_add(amount).ok_or(Overflow)?;
        self.accounted = self.accounted.checked_sub(amount).ok_or(Overflow)?;
        self.claimed = self.claimed.checked_add(amount).ok_or(Overflow)?;
        Ok(amount)
    }
}

impl Verifier {
    /// Credits one share minted by a round whose `acc_at_settle` is given.
    pub fn credit_share(&mut self, acc_at_settle: u128) -> Result<(), Overflow> {
        self.shares = self.shares.checked_add(1).ok_or(Overflow)?;
        self.reward_debt = self.reward_debt.checked_add(acc_at_settle).ok_or(Overflow)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::VerifierStatus;
    use anchor_lang::prelude::Pubkey;

    fn pool() -> RewardPool {
        RewardPool { total_shares: 0, acc_per_share: 0, accounted: 0, claimed: 0, bump: 0 }
    }

    fn verifier() -> Verifier {
        Verifier {
            authority: Pubkey::default(),
            operator: Pubkey::default(),
            status: VerifierStatus::Approved,
            stake: 0,
            open_commits: 0,
            rounds_served: 0,
            agreements: 0,
            slashes: 0,
            slashed: 0,
            shares: 0,
            reward_debt: 0,
            claimed: 0,
            bump: 0,
        }
    }

    #[test]
    fn tokens_go_to_the_shares_that_existed_when_they_arrived() {
        let mut p = pool();
        let (mut a, mut b) = (verifier(), verifier());
        let mut vault = 0u64;

        // 600 arrives before any share: unallocated until round 1 mints A's share.
        vault += 600;
        let r1 = p.mint(vault, 1).unwrap();
        // 300 arrives; then round 2 mints B's share. A gets the 600 and the 300, B nothing of either.
        vault += 300;
        let r2 = p.mint(vault, 1).unwrap();
        // 100 arrives: split between A and B.
        vault += 100;

        // Closing order does not matter: credit B before A.
        b.credit_share(r2).unwrap();
        a.credit_share(r1).unwrap();
        let paid_b = p.claim(vault, &mut b).unwrap();
        vault -= paid_b;
        let paid_a = p.claim(vault, &mut a).unwrap();
        vault -= paid_a;
        assert_eq!((paid_a, paid_b, vault), (950, 50, 0));
        assert_eq!(p.claim(vault, &mut a).unwrap(), 0);
    }

    #[test]
    fn rounding_remainders_stay_in_the_vault() {
        let mut p = pool();
        let mut vs = [verifier(), verifier(), verifier()];
        let acc = p.mint(0, 3).unwrap();
        for v in &mut vs {
            v.credit_share(acc).unwrap();
        }
        let mut vault = 100u64;
        let mut paid = 0;
        for v in &mut vs {
            let amount = p.claim(vault, v).unwrap();
            vault -= amount;
            paid += amount;
        }
        assert_eq!((paid, vault), (99, 1));
        // The remainder is not paid out twice, and later tokens still split evenly.
        vault += 300;
        for v in &mut vs {
            let amount = p.claim(vault, v).unwrap();
            assert_eq!(amount, 100);
            vault -= amount;
        }
    }
}
