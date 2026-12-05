// Which cluster an admin command talks to. Every command prints the RPC hosts it uses and the genesis hash they serve,
// and refuses to plan unless every endpoint serves the expected genesis (RpcChain.checkCluster): the manifest's
// `genesisHash`, or --genesis, or devnet's by default. A host is printed without its path or query, where providers put
// their API keys (`?api-key=…`).

import { DEVNET_GENESIS_HASH } from "@parallax/chain";

/** The endpoint's host, never its path or query (which may carry an API key). */
export const endpointHost = (url: string): string => new URL(url).host;

const BASE58_32 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The genesis hash every endpoint must serve: the flag's or the manifest's (they must agree), else devnet's. */
export function expectedGenesis(flag: string | undefined, manifest: string | undefined): string {
  if (flag !== undefined && manifest !== undefined && flag !== manifest)
    throw new Error(`--genesis ${flag} contradicts the manifest's genesisHash ${manifest}`);
  const genesis = flag ?? manifest ?? DEVNET_GENESIS_HASH;
  if (!BASE58_32.test(genesis)) throw new Error(`genesis hash ${genesis} is not base58`);
  return genesis;
}

/**
 * Prints the endpoints' hosts, then refuses (throws) unless every endpoint serves `genesis`, then prints it.
 * `chain` is an RpcChain over `endpoints`.
 */
export async function bindCluster(
  chain: { checkCluster(genesisHash: string): Promise<void> },
  endpoints: readonly string[],
  genesis: string,
  print: (line: string) => void,
): Promise<void> {
  print(`rpc ${endpoints.map(endpointHost).join(", ")}`);
  await chain.checkCluster(genesis);
  print(`genesis ${genesis} (every endpoint)`);
}
