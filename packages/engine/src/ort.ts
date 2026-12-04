// The ONNX Runtime this process runs, checked down to the native binaries.
//
// The spec pins ORT's version, but a version string is only what the JS package says about itself; the floats come
// from the native library it loads. So the engine pins the sha256 of the binding and the runtime library that
// onnxruntime-node 1.31.1 ships for each platform (from its published package) and refuses to run on any other bytes.

import { toHex } from "@parallax/core";
import * as ort from "onnxruntime-node";
import { dirname, join } from "node:path";
import { EngineRefusal } from "./errors";

/** The onnxruntime-node release this process runs. */
export const ORT_VERSION: string = ort.env.versions.node ?? "unknown";

/** sha256 of the native files onnxruntime-node loads (bin/napi-v6/<platform>/<arch>/), per release and platform. */
const NATIVE: Record<string, Record<string, Record<string, string>>> = {
  "1.31.1": {
    "darwin-arm64": {
      "onnxruntime_binding.node": "95ab5698fbcb34d035ea98266156ad5a06b76d0ee739ea42d660df6901df390a",
      "libonnxruntime.1.dylib": "9a362365243b56da98a2ad65128a32d6f8066d1f39ce697e0fce997adf0586dc",
    },
    "linux-arm64": {
      "onnxruntime_binding.node": "5d943f6bf8f65c40213bac636f19bcb227ee1d188417c4b6a6f70062579cfb84",
      "libonnxruntime.so.1": "152fb7d2f4f06acc5a38627fbca3e56ba2a9b984cb060d2ac500ac272afbb9ba",
    },
    "linux-x64": {
      "onnxruntime_binding.node": "e3a108803b8bd33c8e9691b52921c37bede7a6886251aa41219f053d268ee231",
      "libonnxruntime.so.1": "f19a4da48c4c65e0cdccff82354482f657fa91a3455b66174195b94ca55b0e6f",
    },
  },
};

/** Environment variables that make the dynamic loader map libraries other than the ones next to the binding. */
const LOADER_OVERRIDES = [
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "DYLD_LIBRARY_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_FRAMEWORK_PATH",
];

/** Refuses (EngineRefusal) unless ORT is `version` and its native files on this platform are the pinned bytes. */
export async function checkOrt(version: string): Promise<void> {
  if (ORT_VERSION !== version)
    throw new EngineRefusal(`onnxruntime-node ${ORT_VERSION} does not match the spec's ORT ${version}`);
  // The hashes describe the files on disk; a loader override could map other bytes into this process.
  const overrides = LOADER_OVERRIDES.filter((v) => process.env[v] !== undefined);
  if (overrides.length)
    throw new EngineRefusal(`${overrides.join(", ")} set: the ORT library loaded may not be the pinned one`);
  const platform = `${process.platform}-${process.arch}`;
  const pins = NATIVE[version]?.[platform];
  if (!pins) throw new EngineRefusal(`no pinned ORT ${version} native binaries for ${platform}`);
  const dir = join(
    dirname(Bun.resolveSync("onnxruntime-node/package.json", import.meta.dir)),
    "bin/napi-v6",
    process.platform,
    process.arch,
  );
  for (const [file, sha] of Object.entries(pins)) {
    const f = Bun.file(join(dir, file));
    if (!(await f.exists())) throw new EngineRefusal(`ORT native file ${join(dir, file)} is missing`);
    const got = toHex(new Bun.CryptoHasher("sha256").update(await f.bytes()).digest());
    if (got !== sha) throw new EngineRefusal(`ORT native file ${join(dir, file)} has sha256 ${got}, pinned ${sha}`);
  }
}
