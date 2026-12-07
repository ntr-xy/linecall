// The package index must load in a browser (the web app verifies readings with it, and @parallax/chain imports it), so
// nothing it reaches may import a Node or Bun builtin or touch the Bun or process globals. Node-only code lives in its
// own entries (@parallax/core/models).

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { builtinModules } from "node:module";

const INDEX = join(import.meta.dir, "../src/index.ts");
const BUILTINS = new Set(builtinModules);
const isBuiltin = (spec: string) =>
  spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun" || BUILTINS.has(spec);

/** Every source file the index reaches through relative imports, with each file's non-relative import specifiers. */
function reach(entry: string): Map<string, string[]> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Map<string, string[]>();
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    const source = readFileSync(file, "utf8");
    const external: string[] = [];
    for (const { path } of transpiler.scanImports(source)) {
      // A JSON file (data) imports nothing.
      if (path.startsWith(".") && path.endsWith(".json")) continue;
      if (path.startsWith(".")) stack.push(resolve(dirname(file), path.endsWith(".ts") ? path : `${path}.ts`));
      else external.push(path);
    }
    seen.set(file, external);
  }
  return seen;
}

test("the index reaches no Node or Bun builtin and no Bun or process global", () => {
  const files = reach(INDEX);
  expect(files.size).toBeGreaterThan(5);
  const offending: string[] = [];
  for (const [file, imports] of files) {
    for (const spec of imports) if (isBuiltin(spec)) offending.push(`${file}: imports ${spec}`);
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(readFileSync(file, "utf8"));
    for (const global of ["Bun.", "process."]) if (code.includes(global)) offending.push(`${file}: uses ${global}`);
  }
  expect(offending).toEqual([]);
});

test("the model manifest, which reads files, is outside the index", () => {
  expect([...reach(INDEX).keys()].some((f) => f.endsWith("/models.ts"))).toBe(false);
  expect(reach(join(import.meta.dir, "../src/models.ts")).get(join(import.meta.dir, "../src/models.ts"))).toContain(
    "node:path",
  );
});
