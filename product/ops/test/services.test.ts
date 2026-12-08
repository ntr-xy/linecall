// The services file and what it renders: expansion, the launchd agent (escaped, run from the live checkout with the
// deploying bun), refusal of duplicate names, and recognising an already-running copy of a service however it was
// started (relative or absolute paths), without mistaking another service for it.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutScripts, parseServices, plist, runsService } from "../src/services";

const VARS = { home: "/Users/op", repo: "/Users/op/code/parallax" };
const HOST = { bun: "/opt/bun/bin/bun", path: "/opt/homebrew/bin:/usr/bin:/bin", home: "/Users/op" };
const example = () =>
  parseServices(JSON.parse(readFileSync(join(import.meta.dir, "../services.example.json"), "utf8")), VARS);

test("the example file parses, with ${HOME} and ${REPO} expanded everywhere", () => {
  const cfg = example();
  expect(cfg.live).toBe("/Users/op/.parallax/v3/live");
  const keeper = cfg.services.find((s) => s.name === "keeper")!;
  expect(keeper.command).toContain("/Users/op/code/parallax/.keys/keeper.json");
  const api = cfg.services.find((s) => s.name === "api")!;
  expect(api.env.PARALLAX_DRIP_KEYPAIR).toBe("/Users/op/code/parallax/.keys/drip.json");
  expect(JSON.stringify(cfg)).not.toContain("${");
});

test("duplicate service names are refused", () => {
  const s = { name: "keeper", command: ["bun", "x.ts"] };
  expect(() => parseServices({ live: "l", logs: "g", services: [s, s] }, VARS)).toThrow("unique");
});

test("the agent runs the deploying bun from the live checkout, restarts, and escapes what it embeds", () => {
  const cfg = parseServices(
    {
      live: "${HOME}/live",
      logs: "${HOME}/logs",
      services: [{ name: "api", command: ["bun", "product/api/src/main.ts"], env: { A: 'x&<y>"' }, nice: 5 }],
    },
    VARS,
  );
  const xml = plist(cfg.services[0]!, cfg, HOST);
  expect(xml).toContain("<string>dev.parallax.api</string>");
  expect(xml).toContain("<string>/opt/bun/bin/bun</string>\n    <string>product/api/src/main.ts</string>");
  expect(xml).toContain("<key>WorkingDirectory</key><string>/Users/op/live</string>");
  expect(xml).toContain("<key>KeepAlive</key><true/>");
  expect(xml).toContain("<key>Nice</key><integer>5</integer>");
  expect(xml).toContain("<key>StandardOutPath</key><string>/Users/op/logs/api.log</string>");
  expect(xml).toContain("<string>x&amp;&lt;y&gt;&quot;</string>");
  expect(xml).toContain("<key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string>");
});

test("a running copy is recognised whether started with relative or absolute paths; another service is not", () => {
  const [, a] = example().services;
  expect(a!.name).toBe("verifier-a");
  expect(
    runsService(
      a!,
      "bun operators/verifier/src/main.ts run --key .keys/verifier-a.json --feed tokyo-yasukuni --data /Users/op/.parallax/v3/verifier/a --api http://localhost:8787",
    ),
  ).toBe(true);
  expect(
    runsService(
      a!,
      "/opt/bun/bin/bun /x/live/operators/verifier/src/main.ts run --key /k/verifier-a.json --feed tokyo-yasukuni --data /d/a --api http://localhost:8787",
    ),
  ).toBe(true);
  expect(
    runsService(
      a!,
      "bun operators/verifier/src/main.ts run --key .keys/verifier-b.json --feed tokyo-yasukuni --data /d/b --api http://localhost:8787",
    ),
  ).toBe(false);
  expect(runsService(a!, "vim operators/verifier/src/main.ts")).toBe(false);
});

describe("the scripts a service runs from the checkout", () => {
  test("are its checkout-relative source paths, not its flags, absolute paths or programs", () => {
    const s = parseServices(
      {
        live: "/live",
        logs: "/logs",
        services: [
          { name: "api", command: ["bun", "product/api/src/main.ts"] },
          { name: "keeper", command: ["bun", "operators/keeper/src/main.ts", "run", "--config", "${HOME}/k.json"] },
          { name: "tunnel", command: ["/opt/homebrew/bin/cloudflared", "tunnel", "--config", "${HOME}/t.yml", "run"] },
        ],
      },
      { home: "/home/u", repo: "/repo" },
    ).services;
    expect(s.map(checkoutScripts)).toEqual([["product/api/src/main.ts"], ["operators/keeper/src/main.ts"], []]);
  });
});
