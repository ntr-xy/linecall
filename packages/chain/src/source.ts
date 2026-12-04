// Source locators on chain. The oracle stores @parallax/core's SourceLocator as `SourceLocatorParts`, the struct of
// its binary form's fields (platform || id_len || id), so the struct's Borsh encoding is the binary form. Converting
// through the IDL's coder (the layout's owner here) and core's encodeSource / decodeSource (the validation's owner)
// re-spells neither: a Feed, Round or event field of that type reaches callers as a SourceLocator, and only a valid
// locator does (the program stores checked ones only; anything else is refused, never passed on as raw bytes).

import type { IdlTypes } from "@anchor-lang/core";
import { decodeSource, encodeSource, type SourceLocator } from "@parallax/core";
import type { Normalized } from "./accounts";
import { oracleProgram, type Oracle } from "./programs";

/** The IDL type of a stored locator. */
const SOURCE_TYPE = "sourceLocatorParts";

/** A stored locator's fields as the account coder decodes them (after normalization). */
export type SourceParts = Normalized<IdlTypes<Oracle>["sourceLocatorParts"]>;

/** T with every stored-locator field as a SourceLocator. */
export type WithSources<T> = { [K in keyof T]: T[K] extends SourceParts ? SourceLocator : T[K] };

/** The locator stored as `parts`. Throws SourceError (@parallax/core) on parts that are not a valid locator. */
export function sourceFromParts(parts: SourceParts): SourceLocator {
  const raw = { platform: parts.platform, idLen: parts.idLen, id: Array.from(parts.id) };
  return decodeSource(oracleProgram.coder.types.encode(SOURCE_TYPE, raw));
}

/** The parts an instruction takes for `source`. Throws SourceError on an invalid locator. */
export function sourceToParts(source: SourceLocator): SourceParts {
  const raw = oracleProgram.coder.types.decode(SOURCE_TYPE, Buffer.from(encodeSource(source)));
  return { platform: raw.platform, idLen: raw.idLen, id: Uint8Array.from(raw.id) };
}

const sourceFields = new Map<string, readonly string[]>();

/** The fields of the oracle's IDL type `typeName` (an account or event) that hold a stored locator. */
function sourceFieldsOf(typeName: string): readonly string[] {
  let fields = sourceFields.get(typeName);
  if (fields === undefined) {
    const def = oracleProgram.idl.types?.find((t) => t.name === typeName);
    if (def?.type.kind !== "struct") throw new Error(`IDL: no struct ${typeName}`);
    fields = (def.type.fields ?? [])
      .filter((f) => typeof f.type === "object" && "defined" in f.type && f.type.defined.name === SOURCE_TYPE)
      .map((f) => f.name);
    sourceFields.set(typeName, fields);
  }
  return fields;
}

/** `value` (a normalized oracle account or event of IDL type `typeName`) with its stored locators as SourceLocators. */
export function withSources<T>(typeName: string, value: T): WithSources<T> {
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const field of sourceFieldsOf(typeName)) out[field] = sourceFromParts(out[field] as SourceParts);
  return out as WithSources<T>;
}
