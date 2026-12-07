// Our programs' deployment as anyone can check it, read from the accounts of the live devnet deployment as captured
// once (deployment-devnet.json: the program accounts, the published IDLs' metadata accounts, and the ProgramData
// headers), and from those accounts altered: an IDL that differs from the build, none, one not readable as JSON in the
// account, and an immutable program.

import { deflateSync } from "node:zlib";
import { PublicKey } from "@solana/web3.js";
import { expect, test } from "bun:test";
import {
  canonicalMetadataAddress,
  OUR_PROGRAMS,
  readDeployments,
  type AccountData,
  type Chain,
  type ProgramDeployment,
} from "../src";
import captured from "./deployment-devnet.json";

type Accounts = Map<string, AccountData>;

const live = (): Accounts =>
  new Map(
    captured.accounts.map((a) => [
      a.address,
      { data: Buffer.from(a.data, "base64"), owner: new PublicKey(a.owner), executable: a.executable, lamports: 1 },
    ]),
  );

/** A chain holding exactly `accounts`. */
const holding = (accounts: Accounts): Pick<Chain, "accounts" | "accountHeads"> => ({
  accounts: async (addresses) => addresses.map((a) => accounts.get(a.toBase58()) ?? null),
  accountHeads: async (addresses, length) =>
    addresses.map((a) => {
      const info = accounts.get(a.toBase58());
      return info ? { ...info, data: info.data.subarray(0, length) } : null;
    }),
});

const b58 = (k: PublicKey | null) => k?.toBase58() ?? null;
const summary = (d: ProgramDeployment) => ({
  name: d.name,
  id: d.id.toBase58(),
  loader: d.state.loader,
  upgradeAuthority: d.state.loader === "upgradeable" ? b58(d.state.upgradeAuthority) : undefined,
  deploySlot: d.state.loader === "upgradeable" ? d.state.deploySlot : undefined,
  idl: d.idl.status,
  metadataAddress: d.idl.metadataAddress.toBase58(),
});

const ORACLE = OUR_PROGRAMS[0]!;
const ORACLE_METADATA = canonicalMetadataAddress(ORACLE.id).toBase58();

test("the live deployment: both programs upgradeable by one key, each IDL published and the same as the build", async () => {
  expect((await readDeployments(holding(live()))).map(summary)).toEqual([
    {
      name: "oracle",
      id: "2M8aPFP4oq7uW7yLMWNEavoCRCkSTp9RJoEiy1BGDJUJ",
      loader: "upgradeable",
      upgradeAuthority: "9NRZnmKzqRgwMdMFL3Gd3oKhgWSzdeH7Jna1ZXDAoo4U",
      deploySlot: 530273832,
      idl: "matches",
      metadataAddress: "6A7dmoe7tomUkuSeCuzHAGgyPYMMPQYnwKq6bbsWLkhq",
    },
    {
      name: "pmamm",
      id: "83HQGng5ykjMKmoTKF4hmcq2kahQSvVVq2CF1yLSDtE2",
      loader: "upgradeable",
      upgradeAuthority: "9NRZnmKzqRgwMdMFL3Gd3oKhgWSzdeH7Jna1ZXDAoo4U",
      deploySlot: 530273888,
      idl: "matches",
      metadataAddress: "GM8EdpqKjpvSQZP4eneULpwHfTJKC1dnDZc4Zgq9x8q7",
    },
  ]);
});

/** The live accounts with the oracle's metadata account's data replaced by `edit` of it. */
const withOracleMetadata = (edit: (data: Buffer) => Buffer | null): Accounts => {
  const accounts = live();
  const info = accounts.get(ORACLE_METADATA)!;
  const data = edit(Buffer.from(info.data));
  if (data === null) accounts.delete(ORACLE_METADATA);
  else accounts.set(ORACLE_METADATA, { ...info, data });
  return accounts;
};
/** A metadata account's header with `content` as its data (the header's data length set to match). */
const withContent = (data: Buffer, content: Buffer) => {
  const header = Buffer.from(data.subarray(0, 96));
  header.writeUInt32LE(content.length, 87);
  return Buffer.concat([header, content]);
};
const oracleIdl = async (accounts: Accounts) => (await readDeployments(holding(accounts)))[0]!.idl;

test("an IDL is told apart: the same document, a different one, none, or one not readable as JSON in the account", async () => {
  // The same document with its keys in another order matches; a changed one differs.
  const reordered = Object.fromEntries(Object.entries(ORACLE.idl as object).reverse());
  expect(
    (await oracleIdl(withOracleMetadata((d) => withContent(d, deflateSync(JSON.stringify(reordered)))))).status,
  ).toBe("matches");
  const changed = { ...(ORACLE.idl as object), instructions: [] };
  expect(
    (await oracleIdl(withOracleMetadata((d) => withContent(d, deflateSync(JSON.stringify(changed)))))).status,
  ).toBe("differs");
  // Uncompressed JSON is read as such.
  const plain = (d: Buffer) => {
    const out = withContent(d, Buffer.from(JSON.stringify(ORACLE.idl)));
    out[84] = 0;
    return out;
  };
  expect((await oracleIdl(withOracleMetadata(plain))).status).toBe("matches");

  expect(await oracleIdl(withOracleMetadata(() => null))).toEqual({
    metadataAddress: new PublicKey(ORACLE_METADATA),
    status: "missing",
  });

  const unreadable = async (edit: (d: Buffer) => Buffer) => {
    const idl = await oracleIdl(withOracleMetadata(edit));
    return idl.status === "unreadable" ? idl.reason : idl.status;
  };
  const byte = (at: number, value: number) => (d: Buffer) => ((d[at] = value), d);
  expect(await unreadable(byte(86, 1))).toBe("its data source is url: the content is not in the account");
  expect(await unreadable(byte(86, 2))).toBe("its data source is external: the content is not in the account");
  expect(await unreadable(byte(86, 9))).toBe("data source 9 is not one the Program Metadata Program defines");
  expect(await unreadable(byte(83, 0))).toBe("its encoding is none, not utf8");
  expect(await unreadable(byte(85, 2))).toBe("its format is yaml, not json");
  expect(await unreadable(byte(0, 1))).toBe("account type 1, not metadata (2)");
  expect(await unreadable(byte(96, 0))).toStartWith("its zlib data does not decompress");
  expect(await unreadable((d) => d.subarray(0, 200))).toBe("its data length 12709 exceeds the 104 bytes it holds");
  expect(await unreadable((d) => withContent(d, deflateSync("{ not json")))).toStartWith("its content is not JSON");
  // Another program's IDL at our address cannot pass for ours.
  expect(await unreadable((d) => (OUR_PROGRAMS[1]!.id.toBuffer().copy(d, 1), d))).toBe(
    `it is the metadata of ${OUR_PROGRAMS[1]!.id.toBase58()}`,
  );
});

test("how a program is deployed is a state, never an error: immutable, closed, another loader, not a program, none", async () => {
  const id = ORACLE.id.toBase58();
  const state = async (accounts: Accounts) => (await readDeployments(holding(accounts)))[0]!.state;
  const accounts = live();
  const programData = new PublicKey(accounts.get(id)!.data.subarray(4));
  const head = accounts.get(programData.toBase58())!;
  accounts.set(programData.toBase58(), { ...head, data: Buffer.concat([head.data.subarray(0, 12), Buffer.alloc(33)]) });
  expect(await state(accounts)).toEqual({
    loader: "upgradeable",
    programData,
    upgradeAuthority: null,
    deploySlot: 530273832,
  });
  // Closing an upgradeable program leaves its ProgramData uninitialized, then gone.
  accounts.set(programData.toBase58(), { ...head, data: Buffer.alloc(4) });
  expect(await state(accounts)).toEqual({ loader: "closed", programData });
  accounts.delete(programData.toBase58());
  expect(await state(accounts)).toEqual({ loader: "closed", programData });

  const program = accounts.get(id)!;
  accounts.set(id, { ...program, owner: new PublicKey("CoreBPFLoaderV41111111111111111111111111111") });
  expect(await state(accounts)).toEqual({ loader: "v4" });
  accounts.set(id, { ...program, owner: PublicKey.default, executable: false });
  expect(await state(accounts)).toEqual({ loader: "notProgram", owner: PublicKey.default });
  accounts.delete(id);
  expect(await state(accounts)).toEqual({ loader: "missing" });
  // The other program is read as ever.
  expect((await readDeployments(holding(accounts)))[1]!.state.loader).toBe("upgradeable");
});
