// Content-addressed specs and blobs (the repo's specs/ directory, deployed with the API). A spec is served only if its
// file is canonical and hashes to its name (decodeSpec), a blob only if its bytes hash to their name: what the API
// serves can always be checked against what it is called. Both are immutable, so they are cached for good.

import { decodeSpec, sha256, toHex, type EncodedSpec } from "@parallax/core";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const HEX64 = /^[0-9a-f]{64}$/;

export class SpecStore {
  readonly #dir: string;
  readonly #specs = new Map<string, EncodedSpec>();
  readonly #blobs = new Map<string, Uint8Array>();

  constructor(dir: string) {
    this.#dir = dir;
  }

  /** The spec with this hash, or null if there is no such file. Throws if the file does not hash to its name. */
  spec(hash: string): EncodedSpec | null {
    if (!HEX64.test(hash)) return null;
    const cached = this.#specs.get(hash);
    if (cached) return cached;
    const bytes = read(join(this.#dir, `${hash}.json`));
    if (!bytes) return null;
    const spec = decodeSpec(bytes);
    if (spec.hash !== hash) throw new Error(`specs/${hash}.json hashes to ${spec.hash}`);
    this.#specs.set(hash, spec);
    return spec;
  }

  /** The blob with this sha256, or null. Throws if the file does not hash to its name. */
  blob(hash: string): Uint8Array | null {
    if (!HEX64.test(hash)) return null;
    const cached = this.#blobs.get(hash);
    if (cached) return cached;
    const bytes = read(join(this.#dir, "blobs", hash));
    if (!bytes) return null;
    const got = toHex(sha256(bytes));
    if (got !== hash) throw new Error(`specs/blobs/${hash} hashes to ${got}`);
    this.#blobs.set(hash, bytes);
    return bytes;
  }
}

function read(path: string): Uint8Array | null {
  try {
    return new Uint8Array(readFileSync(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
