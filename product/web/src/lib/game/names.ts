// How a player is named on the cabinet's boards (leaderboard, live plays): the arcade initials their wallet signed,
// else three letters of its address, as an unclaimed high-score row used to show.

/** Three letters of the address: a stand-in until the player enters initials. */
export const addressLetters = (wallet: string): string =>
  wallet
    .replace(/[^A-Za-z]/g, "")
    .slice(0, 3)
    .toUpperCase();

/** A board row's name: `claimed` says whether the player chose it. */
export const boardName = (p: { wallet: string; initials: string | null }): { text: string; claimed: boolean } =>
  p.initials !== null ? { text: p.initials, claimed: true } : { text: addressLetters(p.wallet), claimed: false };
