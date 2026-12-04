// Running a tool to completion with a deadline. Every subprocess the engine starts is bounded: a hung tool must end
// the read with an error, never stall a verifier.
//
// The tool runs in its own process group and the deadline kills the whole group: the pinned yt-dlp is a PyInstaller
// one-file binary whose bootloader forks the real interpreter, and killing only the parent leaves that child running
// (still querying YouTube, still holding our pipes open). Long-running pipelines (the decoder) manage their own
// process.

export class ToolFailure extends Error {
  override name = "ToolFailure";
}

export type ToolResult = { code: number; stdout: Uint8Array; stderr: string };

/** Run `cmd` and collect its output. ToolFailure if it cannot start or its process group outlives `timeoutMs`. */
export async function runTool(
  cmd: string[],
  opts: { timeoutMs: number; env?: Record<string, string | undefined> },
): Promise<ToolResult> {
  let proc;
  try {
    proc = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true, // its own process group, so the deadline reaches every process it forks
      ...(opts.env ? { env: opts.env } : {}),
    });
  } catch (e) {
    throw new ToolFailure(`${cmd[0]} could not start: ${(e as Error).message}`);
  }
  const group = proc.pid;
  const killGroup = () => {
    try {
      process.kill(-group, "SIGKILL");
    } catch {
      // ESRCH: the group has already exited, which is the outcome wanted.
    }
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, opts.timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).bytes(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) throw new ToolFailure(`${cmd[0]} did not finish within ${opts.timeoutMs} ms`);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
    killGroup(); // reap anything the tool left behind
  }
}
