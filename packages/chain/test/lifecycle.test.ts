// The client against the oracle's SBF build in LiteSVM: a full round built only from this package's instruction
// builders and reads, with @parallax/core's commitment, and program errors decoded by name; and a scan that finds an
// account it cannot decode.

import { commitment, Reveal } from "@parallax/core";
import { address } from "@solana/kit";
import { describe, expect, test } from "bun:test";
import {
  allDecoded,
  AccountDecodeError,
  commitsOfRound,
  fetchConfig,
  fetchOracleAccount,
  fetchOracleAccounts,
  isProgramError,
  oracleAccountsWhere,
  oracleIx,
  oraclePda,
  outcome,
  phase,
  ProgramError,
} from "../src";
import { OracleEnv, T0 } from "../src/testing";

const SPEC = new Uint8Array(32).fill(0xb7);
const ROOT = new Uint8Array(32).fill(0x0c);

describe("a round, end to end", async () => {
  const env = await OracleEnv.create();
  const { chain } = env;
  const feed = await env.registerFeed({ name: "tokyo-yasukuni", specHash: SPEC });
  const verifiers = [await env.addVerifier(), await env.addVerifier(), await env.addVerifier()];
  const windowStart = T0 + 600;
  const round = await env.openRound(feed, windowStart);
  const values = [57n, 58n, 57n];
  const salts = verifiers.map((_, i) => new Uint8Array(32).fill(i + 1));
  const reveals = values.map((v) => Reveal.of(v, ROOT, "ok"));

  test("the round snapshots the feed and the config", async () => {
    const r = (await fetchOracleAccount(chain, "round", round))!;
    expect(r.feed.equals(feed)).toBe(true);
    expect(r.windowStart).toBe(BigInt(windowStart));
    expect(r.commitStart).toBe(BigInt(windowStart + env.params.phases.observeSecs));
    expect(r.specHash).toEqual(SPEC);
    expect(phase(r, await chain.now())).toBe("open");
    expect(outcome(r)).toEqual({ kind: "pending" });
  });

  test("a commit before the commit phase is refused with the program's error name", async () => {
    const { authority, verifier } = verifiers[0]!;
    const c = commitment({
      round: round.toBytes(),
      verifier: verifier.toBytes(),
      reveal: reveals[0]!,
      salt: salts[0]!,
    });
    const ix = await oracleIx.commit({ operator: authority.publicKey, verifier, round, commitment: c });
    const err = await chain.send([ix], [authority]).catch((e) => e);
    expect(err).toBeInstanceOf(ProgramError);
    expect(isProgramError(err, "notCommitPhase")).toBe(true);
  });

  test("three verifiers commit, reveal, and the round finalizes", async () => {
    const r0 = (await fetchOracleAccount(chain, "round", round))!;
    chain.setTime(Number(r0.commitStart));
    for (const [i, { authority, verifier }] of verifiers.entries()) {
      const c = commitment({
        round: round.toBytes(),
        verifier: verifier.toBytes(),
        reveal: reveals[i]!,
        salt: salts[i]!,
      });
      await chain.send(
        [await oracleIx.commit({ operator: authority.publicKey, verifier, round, commitment: c })],
        [authority],
      );
    }
    expect((await commitsOfRound(chain, round)).length).toBe(3);

    chain.setTime(Number(r0.commitEnd));
    for (const [i, { authority, verifier }] of verifiers.entries())
      await chain.send(
        [
          await oracleIx.reveal({
            operator: authority.publicKey,
            verifier,
            round,
            reveal: reveals[i]!,
            salt: salts[i]!,
          }),
        ],
        [authority],
      );
    const commits = allDecoded(await commitsOfRound(chain, round));
    expect(commits.map((c) => c.account.reveal?.value).sort()).toEqual([57n, 57n, 58n]);

    chain.setTime(Number(r0.revealEnd));
    const { mint } = await fetchConfig(chain);
    // Any order in: the builder sorts them as the program requires.
    const revealed = commits.map((c) => c.address).reverse();
    await chain.send([await oracleIx.finalize({ mint, feed, round, revealedCommits: revealed })], [env.admin]);
    const r = (await fetchOracleAccount(chain, "round", round))!;
    expect(outcome(r)).toEqual({ kind: "final", value: 57n, evidenceRoot: ROOT });
    expect(phase(r, await chain.now())).toBe("final");
  });

  test("closing commits settles them and releases exposure", async () => {
    const { mint } = await fetchConfig(chain);
    for (const { authority, verifier } of verifiers)
      await chain.send(
        [await oracleIx.closeCommit({ mint, round, verifier, payer: authority.publicKey })],
        [env.admin],
      );
    const vs = await fetchOracleAccounts(
      chain,
      "verifier",
      verifiers.map((v) => v.verifier),
    );
    for (const v of vs) {
      expect(v!.exposure).toBe(0n);
      expect(v!.agreements).toBe(1n);
    }
    expect(await fetchOracleAccount(chain, "commit", oraclePda.commit(round, verifiers[0]!.verifier))).toBeNull();
  });
});

describe("a scan with an account that does not decode", async () => {
  const env = await OracleEnv.create();
  const feed = await env.registerFeed({ name: "tokyo-yasukuni", specHash: SPEC });
  const [good, bad] = [await env.openRound(feed, T0 + 600), await env.openRound(feed, T0 + 1200)];
  // A Round cut after its feed: still found by a scan on its feed, but no Round.
  const account = env.svm.getAccount(address(bad.toBase58()));
  if (!account.exists) throw new Error("no round");
  env.svm.setAccount({ ...account, data: account.data.subarray(0, 8 + 32) });

  test("returns it with its error beside the rest, which the caller may refuse; a point read throws", async () => {
    const scan = await oracleAccountsWhere(env.chain, "round", { feed });
    const byAddress = new Map(scan.map((x) => [x.address.toBase58(), x]));
    expect(scan.length).toBe(2);
    const ok = byAddress.get(good.toBase58())!;
    expect("account" in ok && ok.account.windowStart).toBe(BigInt(T0 + 600));
    const refused = byAddress.get(bad.toBase58())!;
    expect("error" in refused && refused.error).toBeInstanceOf(AccountDecodeError);
    expect(() => allDecoded(scan)).toThrow(AccountDecodeError);
    await expect(fetchOracleAccount(env.chain, "round", bad)).rejects.toThrow(AccountDecodeError);
  });
});
