// ModelManifest schema: one accepting case and one rejecting case per rule, so loosening any rule fails a test.

import { expect, test } from "bun:test";
import { ModelManifest } from "../src/models";

const SHA = "a".repeat(64);
const WEIGHTS_SHA = "b".repeat(64);
const exportEntry = {
  file: "yolox_m_640x320.onnx",
  description: "YOLOX-m at 640x320",
  license: "Apache-2.0",
  source: {
    kind: "export",
    recipe: "export/yolox_m_640x320.py",
    weights: { url: "https://example.org/w.pth", sha256: WEIGHTS_SHA },
  },
};
const urlEntry = { ...exportEntry, file: "yolox_m.onnx", source: { kind: "url", url: "https://example.org/m.onnx" } };

const parses = (entry: unknown, key = SHA) => ModelManifest.safeParse({ [key]: entry }).success;
const withSource = (source: Record<string, unknown>) => ({
  ...exportEntry,
  source: { ...exportEntry.source, ...source },
});

test("valid url and export entries", () => {
  expect(parses(urlEntry)).toBe(true);
  expect(parses(exportEntry)).toBe(true);
});

test.each([
  ["key is not a lowercase sha256", () => parses(exportEntry, SHA.toUpperCase())],
  ["file escapes models/", () => parses({ ...exportEntry, file: "../x.onnx" })],
  ["file is not .onnx", () => parses({ ...exportEntry, file: "model.bin" })],
  ["licence outside the allowed set", () => parses({ ...exportEntry, license: "GPL-3.0" })],
  ["unknown entry key", () => parses({ ...exportEntry, extra: 1 })],
  ["unknown source kind", () => parses(withSource({ kind: "torrent" }))],
  ["unknown source key", () => parses(withSource({ extra: 1 }))],
  ["recipe escapes models/export/", () => parses(withSource({ recipe: "export/../a.py" }))],
  ["recipe outside models/export/", () => parses(withSource({ recipe: "a.py" }))],
  ["recipe with a trailing newline", () => parses(withSource({ recipe: "export/a.py\n" }))],
  ["recipe not a .py file", () => parses(withSource({ recipe: "export/a.sh" }))],
  ["missing weights", () => parses({ ...exportEntry, source: { kind: "export", recipe: "export/a.py" } })],
  [
    "uppercase weights sha256",
    () => parses(withSource({ weights: { url: "https://example.org/w.pth", sha256: WEIGHTS_SHA.toUpperCase() } })),
  ],
  [
    "unknown weights key",
    () => parses(withSource({ weights: { url: "https://example.org/w.pth", sha256: WEIGHTS_SHA, size: 1 } })),
  ],
  ["weights url not a url", () => parses(withSource({ weights: { url: "w.pth", sha256: WEIGHTS_SHA } }))],
])("rejects: %s", (_name, run) => expect(run()).toBe(false));
