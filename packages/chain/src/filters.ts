// getProgramAccounts filters on an account's fields, with offsets computed from the program's IDL (the layout's one
// owner here), never written by hand. Only fields after fixed-size fields have a fixed offset; asking for one behind a
// string, vector or option throws, as does a field or type the IDL does not have.

import { base58 } from "@scure/base";
import type { GetProgramAccountsFilter, PublicKey } from "@solana/web3.js";
import { oracleProgram, pmAmmProgram, pmammProgram } from "./programs";

type IdlType = string | { array: [IdlType, number] } | { defined: { name: string } } | Record<string, unknown>;
type IdlTypeDef = {
  name: string;
  type:
    | { kind: "struct"; fields?: readonly { name: string; type: IdlType }[] }
    | { kind: "enum"; variants: readonly { name: string; fields?: readonly unknown[] }[] };
};
type IdlLike = {
  accounts?: readonly { name: string; discriminator: readonly number[] }[];
  types?: readonly IdlTypeDef[];
};

/** The programs whose accounts can be filtered on, by their IDLs (camelCase names, as Anchor's client converts them). */
export const FILTERABLE = {
  oracle: oracleProgram,
  pmamm: pmammProgram,
  pmAmm: pmAmmProgram,
} as const;
export type FilterableProgram = keyof typeof FILTERABLE;

const PRIMITIVE: Record<string, number> = {
  bool: 1,
  u8: 1,
  i8: 1,
  u16: 2,
  i16: 2,
  u32: 4,
  i32: 4,
  f32: 4,
  u64: 8,
  i64: 8,
  f64: 8,
  u128: 16,
  i128: 16,
  pubkey: 32,
};

const idlOf = (program: FilterableProgram) => FILTERABLE[program].idl as unknown as IdlLike;

function typeDef(idl: IdlLike, name: string): IdlTypeDef {
  const def = idl.types?.find((t) => t.name === name);
  if (!def) throw new Error(`IDL: no type ${name}`);
  return def;
}

/** Borsh size of a fixed-size type; throws for variable-size ones. */
function fixedSize(idl: IdlLike, ty: IdlType): number {
  if (typeof ty === "string") {
    const n = PRIMITIVE[ty];
    if (n === undefined) throw new Error(`IDL: ${ty} has no fixed size`);
    return n;
  }
  if ("array" in ty) {
    const [inner, len] = ty.array as [IdlType, number];
    return fixedSize(idl, inner) * len;
  }
  if ("defined" in ty) {
    const def = typeDef(idl, (ty.defined as { name: string }).name);
    if (def.type.kind === "struct") return (def.type.fields ?? []).reduce((n, f) => n + fixedSize(idl, f.type), 0);
    if (def.type.variants.every((v) => !v.fields || v.fields.length === 0)) return 1;
    throw new Error(`IDL: enum ${def.name} carries data and has no fixed size`);
  }
  throw new Error(`IDL: ${JSON.stringify(ty)} has no fixed size`);
}

function discriminator(idl: IdlLike, account: string): Uint8Array {
  const def = idl.accounts?.find((a) => a.name === account);
  if (!def) throw new Error(`IDL: no account ${account}`);
  return Uint8Array.from(def.discriminator);
}

/** Offset of `field` in `account`'s data (after its discriminator). */
export function fieldOffset(program: FilterableProgram, account: string, field: string): number {
  const idl = idlOf(program);
  const def = typeDef(idl, account);
  if (def.type.kind !== "struct") throw new Error(`IDL: ${account} is not a struct`);
  let offset = discriminator(idl, account).length;
  for (const f of def.type.fields ?? []) {
    if (f.name === field) return offset;
    offset += fixedSize(idl, f.type);
  }
  throw new Error(`IDL: ${account} has no field ${field}`);
}

/** The Borsh byte of a fieldless enum variant (its position in the IDL). */
export function variantByte(program: FilterableProgram, enumName: string, variant: string): Uint8Array {
  const def = typeDef(idlOf(program), enumName);
  if (def.type.kind !== "enum") throw new Error(`IDL: ${enumName} is not an enum`);
  const i = def.type.variants.findIndex((v) => v.name === variant);
  if (i < 0) throw new Error(`IDL: ${enumName} has no variant ${variant}`);
  return Uint8Array.of(i);
}

/** Accounts of this type whose fields equal the given bytes (public keys or raw bytes). */
export function accountFilter(
  program: FilterableProgram,
  account: string,
  fields: Record<string, PublicKey | Uint8Array> = {},
): GetProgramAccountsFilter[] {
  return [
    { memcmp: { offset: 0, bytes: base58.encode(discriminator(idlOf(program), account)) } },
    ...Object.entries(fields).map(([field, value]) => ({
      memcmp: {
        offset: fieldOffset(program, account, field),
        bytes: base58.encode(value instanceof Uint8Array ? value : value.toBytes()),
      },
    })),
  ];
}
