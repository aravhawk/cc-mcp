import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** The file the service, the CLI and the setup wizard share, so every entry point sees the same configuration. */
export function envFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CC_MCP_ENV_FILE?.trim() || join(homedir(), '.config', 'cc-mcp', 'env');
}

export function parseEnv(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const value = match[2]!;
    const quoted = /^(["'])(.*?)\1(?:\s+#.*)?$/.exec(value);
    values[match[1]!] = quoted ? quoted[2]! : value.replace(/\s+#.*$/, '');
  }
  return values;
}

function readEnvFile(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Fills in variables that are not already set; the real environment always wins. Returns the file when it existed. */
export function loadEnvFile(env: NodeJS.ProcessEnv = process.env, file = envFilePath(env)): string | undefined {
  const text = readEnvFile(file);
  if (text === undefined) return undefined;
  for (const [key, value] of Object.entries(parseEnv(text))) env[key] ??= value;
  return file;
}

/** Written beside the file and renamed over it, so a power cut never leaves a half-written config. Always mode 0600. */
function writePrivate(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

const keyLine = (keys: string[]) => new RegExp(`^\\s*(export\\s+)?(${keys.join('|')})\\s*=`);

/** Quotes a value only when parseEnv would otherwise read it differently. */
function formatValue(key: string, value: string): string {
  if (/[\r\n]/.test(value)) throw new Error(`${key} cannot contain a line break`);
  if (!/\s#|^\s|\s$|^["']/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  return `"${value}"`;
}

/** Sets keys in place, keeping comments and unrelated lines. The file stays private because it can hold a Claude token. */
export function setEnvValues(file: string, values: Record<string, string>): void {
  const lines = (readEnvFile(file) ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${formatValue(key, value)}`;
    // parseEnv gives the last assignment precedence, including exported overrides.
    const pattern = keyLine([key]);
    const at = lines.findLastIndex((l) => pattern.test(l));
    if (at >= 0) lines[at] = line;
    else lines.push(line);
  }
  writePrivate(file, lines.join('\n') + '\n');
}

export function removeEnvValues(file: string, keys: string[]): void {
  const text = readEnvFile(file);
  if (text === undefined) return;
  writePrivate(file, text.split('\n').filter((line) => !keyLine(keys).test(line)).join('\n'));
}
