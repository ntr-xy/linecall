# Security

Linecall runs on Solana **devnet** with play-money collateral (mock USDC). Nothing here holds real value, but the
programs, the verifier and the keeper are written with mainnet in mind, and we want to hear about anything that would
break them.

## Reporting

Report privately through GitHub's **Report a vulnerability** button on this repository (Security tab → Advisories).
Please don't open a public issue for a vulnerability.

Useful to include: the component (program, verifier, keeper, API, web), what an attacker gains (funds, a wrong
settlement, a stuck round or market, a denial of service), and the steps or transaction that show it.

## In scope

- `programs/oracle` and `programs/pmamm`: settlement, custody of stake and fees, round and market
  lifecycle.
- `packages/engine` and `operators/verifier`: anything that makes an honest verifier report a count the
  pinned spec would not produce, or lets a dishonest one pass the view check.
- `operators/keeper`, `product/api` and `product/web`: anything that moves a player's or the keeper's funds
  unexpectedly.

## Known and disclosed

The trade-offs of this deployment (one upgrade key, allowlisted verifiers, one operator running all three verifiers,
the view check proving which camera but not when) are listed in the README under "What a count proves, and what you
trust". They are design decisions for devnet, not vulnerabilities.
