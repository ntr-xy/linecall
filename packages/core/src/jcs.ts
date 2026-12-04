// Integer-only RFC 8785 JSON Canonicalization Scheme.
//
// Numbers must be safe integers (|n| <= 2^53 - 1), so the hard part of JCS (ECMAScript float formatting) never
// arises and every language agrees by construction. Object keys sort by UTF-16 code units; strings use JSON.stringify
// escaping, which is exactly JCS's. Locked by vectors/jcs.json, which a future Rust implementation must also pass.

export class JcsError extends Error {
  override name = "JcsError";
}

/** Canonical JSON text of a value. Throws JcsError on anything outside integer-only JSON. */
export function canonicalize(value: unknown): string {
  return write(value, "$");
}

const utf8 = new TextEncoder();
export const canonicalBytes = (value: unknown): Uint8Array => utf8.encode(canonicalize(value));

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Parse bytes that must already be canonical. This one rule rejects whitespace, unsorted or duplicate keys,
 * non-integer spellings (1.0, 1e2, -0), unnecessary escapes and invalid UTF-8.
 */
export function parseCanonical(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = strictUtf8.decode(bytes);
  } catch {
    throw new JcsError("not valid UTF-8");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    throw new JcsError(`not JSON: ${(e as Error).message}`);
  }
  if (canonicalize(value) !== text) throw new JcsError("not in canonical form");
  return value;
}

function write(v: unknown, path: string): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(v)) throw new JcsError(`${path}: ${v} is not a safe integer`);
      return String(v === 0 ? 0 : v); // -0 serializes as 0, per JCS
    case "string":
      return writeString(v, path);
    case "object": {
      if (Array.isArray(v)) return `[${v.map((x, i) => write(x, `${path}[${i}]`)).join(",")}]`;
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) throw new JcsError(`${path}: not a plain object`);
      const keys = Object.keys(v).sort(compareUtf16);
      return `{${keys.map((k) => `${writeString(k, path)}:${write((v as Record<string, unknown>)[k], `${path}.${k}`)}`).join(",")}}`;
    }
    default:
      throw new JcsError(`${path}: ${typeof v} is not JSON`);
  }
}

function writeString(s: string, path: string): string {
  if (!s.isWellFormed()) throw new JcsError(`${path}: string has a lone surrogate`);
  return JSON.stringify(s);
}

// Plain < / > on JS strings compares UTF-16 code units, which is exactly JCS's order.
const compareUtf16 = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
