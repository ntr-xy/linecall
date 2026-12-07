// Small text forms shared across screens.

/** A long base58 key or hash shortened to its ends: "AbE9…FcTR". */
export const shortKey = (s: string, n = 4): string => `${s.slice(0, n)}…${s.slice(-n)}`;
