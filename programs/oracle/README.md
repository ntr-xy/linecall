# oracle

The Solana program at the heart of the protocol. It knows nothing about markets: feeds (a camera, a spec, a cadence,
operating hours), verifiers (staked identities), one commit-reveal round per feed window settled on the median, an
hour-of-day histogram per feed, and a reward pool. `odds` holds the opening-price and eligibility rules markets use;
`consensus`, `histogram`, `odds` and `schedule` are pure.

Devnet: `2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ`.

```sh
scripts/build-sbf.sh oracle     # target/deploy/oracle.so and its IDL (the only supported build route)
cargo test -p oracle
```
