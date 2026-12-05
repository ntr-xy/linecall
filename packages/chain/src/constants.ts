// Constants owned by the programs' crates (and Anchor's), as packages/chain/vectors writes them from those crates into
// constants.json: used as they are, never retyped here. `cargo test -p chain-vectors` fails when the file is stale.

import generated from "./constants.json";

/** Anchor's `EVENT_IX_TAG_LE`: the first 8 bytes of every `emit_cpi!` self-CPI's data, before the event's own. */
export const EVENT_IX_TAG: Uint8Array = Uint8Array.from(Buffer.from(generated.eventIxTag, "hex"));

/**
 * `pmamm::OPEN_MARKET_COMPUTE_UNITS`: the compute-unit limit a transaction opening a market requests, measured by the
 * adapter's sweep for a transaction of its compute-budget instructions and one `open_market`, nothing else
 * (`openMarketTransaction`).
 */
export const OPEN_MARKET_COMPUTE_UNITS: number = generated.openMarketComputeUnits;
