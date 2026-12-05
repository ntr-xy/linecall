// Instruction arguments checked against the IDL before Anchor encodes them. Anchor's encoder does not refuse every
// value outside an argument's Rust type (a fractional or out-of-range number can be truncated or wrapped on the way to
// the wire), so every builder's `methods` go through `checkedMethods`: each argument is walked along its IDL type and
// every integer in it must fit its type (ints.ts, the one range check), as the JS form Anchor encodes it from (a
// number up to 32 bits, a BN above). Anything else of the wrong shape is refused too, before any encoding.

import { BN, type Idl } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import { int, isIntType, takesNumber } from "./ints";

/** An IDL type as the program's (camelCased) IDL spells it. */
type IdlType =
  | string
  | { option: IdlType }
  | { coption: IdlType }
  | { vec: IdlType }
  | { array: [IdlType, number] }
  | { defined: { name: string; generics?: unknown[] } };

type Field = { name: string; type: IdlType } | IdlType;
type Fields = readonly Field[] | undefined;
type TypeDef = { name: string; type: { kind: "struct"; fields?: Fields } | { kind: string; variants?: unknown } };

const shape = (what: string, expected: string, v: unknown) =>
  new TypeError(`${what} is not ${expected}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);

function checkFields(idl: Idl, fields: Fields, v: unknown, what: string): void {
  if (fields === undefined || fields.length === 0) return;
  const named = typeof fields[0] === "object" && fields[0] !== null && "name" in fields[0];
  if (!named) {
    if (!Array.isArray(v) || v.length !== fields.length) throw shape(what, `a ${fields.length}-tuple`, v);
    fields.forEach((t, i) => check(idl, t as IdlType, v[i], `${what}.${i}`));
    return;
  }
  if (v === null || typeof v !== "object") throw shape(what, "a struct", v);
  for (const f of fields as { name: string; type: IdlType }[])
    check(idl, f.type, (v as Record<string, unknown>)[f.name], `${what}.${f.name}`);
}

function checkDefined(idl: Idl, name: string, v: unknown, what: string): void {
  const def = (idl.types as readonly TypeDef[] | undefined)?.find((t) => t.name === name);
  if (!def) throw new Error(`IDL: no type ${name}`);
  const type = def.type;
  if (type.kind === "struct") return checkFields(idl, (type as { fields?: Fields }).fields, v, what);
  if (type.kind !== "enum") throw new Error(`IDL: type ${name} of kind ${type.kind} is not supported`);
  const variants = (type as { variants: readonly { name: string; fields?: Fields }[] }).variants;
  const keys = v !== null && typeof v === "object" ? Object.keys(v) : [];
  const variant = keys.length === 1 ? variants.find((x) => x.name === keys[0]) : undefined;
  if (!variant) throw shape(what, `a variant of ${name}`, v);
  checkFields(idl, variant.fields, (v as Record<string, unknown>)[variant.name], `${what}.${variant.name}`);
}

/** Refuses `v` unless it is a value of `type` as Anchor encodes it. */
function check(idl: Idl, type: IdlType, v: unknown, what: string): void {
  if (typeof type === "string") {
    if (isIntType(type)) {
      if (takesNumber(type)) {
        if (typeof v !== "number") throw shape(what, `a number (${type})`, v);
        int(type, v, what);
      } else {
        if (!BN.isBN(v)) throw shape(what, `a BN (${type})`, v);
        int(type, BigInt((v as BN).toString()), what);
      }
      return;
    }
    if (type === "bool" && typeof v !== "boolean") throw shape(what, "a bool", v);
    if (type === "string" && typeof v !== "string") throw shape(what, "a string", v);
    if (type === "pubkey" && !(v instanceof PublicKey)) throw shape(what, "a public key", v);
    if (type === "bytes" && !(v instanceof Uint8Array || Array.isArray(v))) throw shape(what, "bytes", v);
    if (!["bool", "string", "pubkey", "bytes"].includes(type)) throw new Error(`IDL: type ${type} is not supported`);
    return;
  }
  if ("option" in type || "coption" in type) {
    if (v !== null && v !== undefined) check(idl, "option" in type ? type.option : type.coption, v, what);
    return;
  }
  if ("vec" in type) {
    if (!Array.isArray(v)) throw shape(what, "a vec", v);
    v.forEach((x, i) => check(idl, type.vec, x, `${what}[${i}]`));
    return;
  }
  if ("array" in type) {
    const [inner, length] = type.array;
    if (!Array.isArray(v) || v.length !== length) throw shape(what, `an array of ${length}`, v);
    v.forEach((x, i) => check(idl, inner, x, `${what}[${i}]`));
    return;
  }
  if (type.defined.generics?.length) throw new Error(`IDL: generic type ${type.defined.name} is not supported`);
  checkDefined(idl, type.defined.name, v, what);
}

/** Refuses `args` unless they are the arguments of the IDL's instruction `ix` (camelCase), each of its type. */
export function checkArgs(idl: Idl, ix: string, args: readonly unknown[]): void {
  const def = idl.instructions.find((i) => i.name === ix);
  if (!def) throw new Error(`IDL: no instruction ${ix}`);
  if (args.length !== def.args.length) throw new TypeError(`${ix}: ${args.length} arguments, not ${def.args.length}`);
  def.args.forEach((a, i) => check(idl, a.type as IdlType, args[i], `${ix}.${a.name}`));
}

/** `program.methods`, with every instruction's arguments checked (`checkArgs`) before Anchor sees them. */
export function checkedMethods<P extends { idl: Idl; methods: object }>(program: P): P["methods"] {
  return new Proxy(program.methods, {
    get(target, name, receiver) {
      const build: unknown = Reflect.get(target, name, receiver);
      if (typeof name !== "string" || typeof build !== "function") return build;
      return (...args: unknown[]) => {
        checkArgs(program.idl, name, args);
        return build.apply(target, args);
      };
    },
  });
}
