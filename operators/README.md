# Operators

The processes and the custody tool that run a deployment of the protocol. Each reads its RPC endpoints from the
repo-root `.env` (format: [.env.example](../.env.example)) and takes its key with `--key`; keys stay outside every
checkout. On the live deployment they run under launchd via [product/ops](../product/ops).

| | |
| --- | --- |
| [verifier](verifier) | `parallax-verifier`: a staked verifier that counts each window with the engine, commits, then reveals |
| [keeper](keeper) | `parallax-keeper`: opens and cranks rounds; opens, seeds and resolves markets, and sweeps their fees |
| [admin](admin) | `parallax-admin`: deployment setup and custody operations, plan first and `--apply` to send; [RUNBOOK.md](admin/RUNBOOK.md) |
