import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export type LogLevel = 'info' | 'warn' | 'error';

// `unknown` catch values aren't always Error instances (a rejected fetch, a thrown string/object).
// Node's fetch says only "fetch failed" and keeps the reason in `cause`, whose own message is empty
// for a dual-stack connect failure (an AggregateError carrying just a `code`).
export const errorMessage = (err: unknown): string => {
  if (!(err instanceof Error)) return String(err);
  const own = err.message || ((err as NodeJS.ErrnoException).code ?? err.name);
  if (!(err.cause instanceof Error)) return own;
  const cause = errorMessage(err.cause);
  // Some callers already quote the cause in their own message.
  return own.includes(cause) ? own : `${own}: ${cause}`;
};

// Tests write to their own log: a test run concurrent with a live refresh would interleave
// fixture lines into the real log. `make test` sets NODE_ENV=test.
const LOG_PATH = join(
  process.cwd(),
  'logs',
  process.env.NODE_ENV === 'test' ? 'test.log' : 'pipeline.log'
);
const ESCAPED_QUOTE = String.raw`\"`;
let logDirReady = false;

const ensureLogDir = (): void => {
  if (logDirReady) return;
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    logDirReady = true;
  } catch {
    // dir creation is best-effort; appendFileSync failures are also tolerated below
  }
};

// Register-derived text (an upstream cell echoed into an error/lookup-default log field) can carry
// a raw newline; unescaped it would start a second, unprefixed logfmt line in the output stream.
function escape(v: unknown): string {
  let s: string;
  if (v == null) {
    s = '';
  } else if (typeof v === 'string') {
    s = v;
  } else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') {
    s = String(v);
  } else {
    try {
      s = JSON.stringify(v) ?? '';
    } catch {
      s = '[Unserializable]';
    }
  }
  s = s.replaceAll(/[\r\n\t]/g, ' ');
  if (!s.includes(' ') && !s.includes('"') && !s.includes('\\')) return s;
  return `"${s.replaceAll('\\', '\\\\').replaceAll('"', ESCAPED_QUOTE)}"`;
}

export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const parts: string[] = [`ts=${new Date().toISOString()}`, `level=${level}`, `event=${event}`];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(`${k}=${escape(v)}`);
  }
  const line = parts.join(' ');
  // stderr: stdout carries a command's result, which callers parse.
  console.error(line);
  ensureLogDir();
  try {
    appendFileSync(LOG_PATH, line + '\n');
  } catch {
    // log write failures are non-fatal
  }
}
