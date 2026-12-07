// A Chain that behaves like `base` except where `overrides` says otherwise: for tests that fault-inject or record one
// method. Every other method delegates, so a method added to Chain never has to be re-listed in a test.

import type { Chain } from "../chain";

export function overrideChain(base: Chain, overrides: Partial<Chain>): Chain {
  const delegate: Chain = {
    accounts: (addresses) => base.accounts(addresses),
    accountHeads: (addresses, length) => base.accountHeads(addresses, length),
    programAccounts: (programId, filters) => base.programAccounts(programId, filters),
    now: () => base.now(),
    send: (ixs, signers, options) => base.send(ixs, signers, options),
    signatureLanded: (signature) => base.signatureLanded(signature),
  };
  return { ...delegate, ...overrides };
}
