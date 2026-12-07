// Line logs on stderr: ISO time, level, message. ERROR lines are what an operator alerts on.

export type Logger = {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
};

export function lineLogger(write: (line: string) => void = (l) => process.stderr.write(l + "\n")): Logger {
  const at = (level: string) => (msg: string) => write(`${new Date().toISOString()} ${level} [keeper] ${msg}`);
  return { info: at("INFO"), warn: at("WARN"), error: at("ERROR") };
}
