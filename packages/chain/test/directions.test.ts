// `@parallax/chain/directions` is what a browser screen imports to name a swap direction without the package's whole
// entry: anything this module imported would come with it into the play app's first load (Anchor, web3.js).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the directions module imports nothing", () => {
  const source = readFileSync(new URL("../src/directions.ts", import.meta.url), "utf8");
  expect(source).not.toMatch(/^\s*(import|export\s+\*|export\s+\{[^}]*\}\s+from)\b/m);
});
