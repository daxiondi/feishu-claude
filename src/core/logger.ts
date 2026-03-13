const LEVEL_COLORS: Record<string, string> = {
  DEBUG: "\x1b[90m",
  INFO: "\x1b[36m",
  WARN: "\x1b[33m",
  ERROR: "\x1b[31m",
};
const RESET = "\x1b[0m";

function fmt(level: string, ...args: unknown[]): void {
  const ts = new Date().toISOString().slice(11, 23);
  const color = LEVEL_COLORS[level] ?? "";
  const prefix = `${color}[${ts}] ${level}${RESET}`;
  // eslint-disable-next-line no-console
  console.log(prefix, ...args);
}

export const log = {
  debug: (...args: unknown[]) => fmt("DEBUG", ...args),
  info: (...args: unknown[]) => fmt("INFO", ...args),
  warn: (...args: unknown[]) => fmt("WARN", ...args),
  error: (...args: unknown[]) => fmt("ERROR", ...args),
};
