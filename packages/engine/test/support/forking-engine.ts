// A stand-in engine process for test/decode.test.ts: installs the CLI's signal handling, starts a tool that forks a
// long-lived child in its own process group (like the PyInstaller yt-dlp), reports "started" on stdout, and waits.
//   bun forking-engine.ts <marker> [tool deadline ms, default 60000]
import { exitOnSignals, runTool } from "../../src/proc";

exitOnSignals();
const marker = process.argv[2]!;
const tool = runTool(["sh", "-c", `(sleep ${marker}; echo late) & sleep ${marker}`], {
  timeoutMs: Number(process.argv[3] ?? 60_000),
});
await Bun.sleep(300);
process.stdout.write("started\n");
await tool;
