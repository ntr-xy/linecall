// Running a tool to completion with a deadline. Every subprocess the engine starts is bounded: a hung tool must end
// the read with an error, never stall a verifier. Long-running pipelines (the decoder) manage their own process.

export class ToolFailure extends Error {
  override name = "ToolFailure";
}

export type ToolResult = { code: number; stdout: Uint8Array; stderr: string };

/** Run `cmd` and collect its output. ToolFailure if it cannot start or outlives `timeoutMs`. */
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
      timeout: opts.timeoutMs,
      killSignal: "SIGKILL",
      ...(opts.env ? { env: opts.env } : {}),
    });
  } catch (e) {
    throw new ToolFailure(`${cmd[0]} could not start: ${(e as Error).message}`);
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (proc.signalCode === "SIGKILL" && proc.killed)
    throw new ToolFailure(`${cmd[0]} did not finish within ${opts.timeoutMs} ms`);
  return { code, stdout, stderr };
}
