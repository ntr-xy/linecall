import { cx } from "./cx";

/**
 * What a player trusts us for, in one place: the app's Proof page (#trust) and the docs both print it. It says what the
 * code and the operations are; change it when they change. Colours come from where it sits.
 */
export function TrustList({ className }: { className?: string }) {
  return (
    <ul className={cx("grid list-disc gap-2 pl-5 leading-relaxed", className)}>
      <li>
        One devnet key can upgrade both programs, replacing their code. The same key is the oracle's config authority,
        which can:
        <ul className="mt-1.5 grid list-[circle] gap-1 pl-5">
          <li>approve and revoke verifiers;</li>
          <li>
            set the oracle's parameters (verifier stake, feed bond, slash amount, round phases, reward share, round
            retention) for feeds registered and rounds opened afterwards;
          </li>
          <li>set each feed's quorum and tolerance, and whether it earns rewards;</li>
          <li>withdraw slashed stake from the treasury;</li>
          <li>
            on every rewarded feed, which it holds as custodian: change the counting spec, set the operating hours,
            appoint who may move the feed to a new camera stream, and retire the feed;
          </li>
          <li>hand its role to another key.</li>
        </ul>
        It moves to a Squads multisig before mainnet.
      </li>
      <li>
        Our keeper opens every market and seeds its first liquidity in the same transaction. The adapter would let
        anyone open one.
      </li>
      <li>The three verifiers run on one machine today.</li>
      <li>
        Every trade pays a 2% fee on its mUSDC side. Half goes to the pm-AMM protocol DAO, half to the market's
        authority, the adapter, which can only pass it on to the verifiers' reward pool.
      </li>
      <li>
        mUSDC is the pm-AMM faucet's devnet token. It has no name in wallets, so yours may list it as an unknown token.
      </li>
    </ul>
  );
}
