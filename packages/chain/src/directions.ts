// pm-AMM's swap directions, and the ones a player's buy and sale use: plain data with no imports, so a browser screen
// that only needs to name a direction (to quote one) can take this module alone (`@parallax/chain/directions`)
// instead of the package's whole entry, which brings Anchor and web3.js with it.

/** pm-AMM `SwapDirection`, as Anchor names its variants (IDL order). */
export const SWAP_DIRECTIONS = ["usdcToYes", "usdcToNo", "yesToUsdc", "noToUsdc", "yesToNo", "noToYes"] as const;
export type SwapDirection = (typeof SWAP_DIRECTIONS)[number];

export type Side = "yes" | "no";

/** The swap that buys a side with collateral, and the one that sells it back. */
export const BUY_DIRECTION = { yes: "usdcToYes", no: "usdcToNo" } as const satisfies Record<Side, SwapDirection>;
export const SELL_DIRECTION = { yes: "yesToUsdc", no: "noToUsdc" } as const satisfies Record<Side, SwapDirection>;
