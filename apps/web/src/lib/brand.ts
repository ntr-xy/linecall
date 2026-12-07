// The product's visible brand, in one place so a rename is one edit (the user may rename the product before launch).
export const BRAND = {
  name: "Parallax",
  /** The marquee wordmark, split where the second half takes the shell colour. */
  wordmark: ["PARAL", "LAX"] as const,
  tagline: "Bet the street. Live.",
  oneLiner: "A live street camera becomes a market, and anyone can rerun the count that settles it.",
  /** The source: programs, engine, verifier and this site. Its README holds the setup and the rerun instructions. */
  repo: "https://github.com/ntr-xy/parallax",
} as const;
