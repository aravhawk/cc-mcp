import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
    let value = match[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length > 1 && value.endsWith(quote)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    values[match[1]!] = value;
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

/** Sets keys in place, keeping comments and unrelated lines. The file stays private because it can hold a Claude token. */
export function setEnvValues(file: string, values: Record<string, string>): void {
  const lines = (readEnvFile(file) ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const [key, value] of Object.entries(values)) {
    const at = lines.findIndex((line) => new RegExp(`^\\s*(export\\s+)?${key}\\s*=`).test(line));
    if (at >= 0) lines[at] = `${key}=${value}`;
    else lines.push(`${key}=${value}`);
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function removeEnvValues(file: string, keys: string[]): void {
  const text = readEnvFile(file);
  if (text === undefined) return;
  const drop = new RegExp(`^\\s*(export\\s+)?(${keys.join('|')})\\s*=`);
  writeFileSync(file, text.split('\n').filter((line) => !drop.test(line)).join('\n'), { mode: 0o600 });
}
