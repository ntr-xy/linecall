// Line logs on stderr: ISO time, level, the verifier's tag, message. Errors are what an operator alerts on.

export type Logger = {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
};

export function lineLogger(tag: string, write: (line: string) => void = (l) => process.stderr.write(l + "\n")): Logger {
  const at = (level: string) => (msg: string) => write(`${new Date().toISOString()} ${level} [${tag}] ${msg}`);
  return { info: at("INFO"), warn: at("WARN"), error: at("ERROR") };
}
