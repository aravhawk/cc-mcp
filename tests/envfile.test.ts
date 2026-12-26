import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { loadEnvFile, parseEnv, removeEnvValues, setEnvValues } from '../src/envfile.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-env-')));

describe('env file', () => {
  it('updates the effective value when a later export overrides a setting', ({ onTestFinished }) => {
    const dir = tmp();
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'env');
    writeFileSync(file, 'CC_MCP_PORT=8787\n# local override\n  export CC_MCP_PORT = 9000\n');
    setEnvValues(file, { CC_MCP_PORT: '9100' });
    const env: NodeJS.ProcessEnv = {};
    loadEnvFile(env, file);
    expect(env.CC_MCP_PORT).toBe('9100');
    expect(readFileSync(file, 'utf8')).toContain('# local override');
  });

  it('parses plain, exported and quoted values and ignores comments', () => {
    const parsed = parseEnv('# c\nA=1\nexport B="two words"\nC=\'x\'\nD=value # trailing\nbad line\n');
    expect(parsed).toEqual({ A: '1', B: 'two words', C: 'x', D: 'value' });
  });

  it('fills in missing variables but never overrides the real environment', () => {
    const file = join(tmp(), 'env');
    writeFileSync(file, 'CC_MCP_PORT=9000\nCC_MCP_HOST=0.0.0.0\n');
    const env: NodeJS.ProcessEnv = { CC_MCP_PORT: '8000' };
    expect(loadEnvFile(env, file)).toBe(file);
    expect(env).toEqual({ CC_MCP_PORT: '8000', CC_MCP_HOST: '0.0.0.0' });
    expect(loadEnvFile({}, join(tmp(), 'missing'))).toBeUndefined();
  });

  it('updates keys in place, keeps comments, and leaves the file private', () => {
    const file = join(tmp(), 'sub', 'env');
    setEnvValues(file, { CC_MCP_PUBLIC_URL: 'https://a.example.com' });
    writeFileSync(file, readFileSync(file, 'utf8') + '# keep me\nOTHER=1\n');
    setEnvValues(file, { CC_MCP_PUBLIC_URL: 'https://b.example.com', CC_MCP_TRUST_PROXY: 'true' });
    expect(readFileSync(file, 'utf8')).toBe('CC_MCP_PUBLIC_URL=https://b.example.com\n# keep me\nOTHER=1\nCC_MCP_TRUST_PROXY=true\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('env file quoting', () => {
  it('reads a quoted value followed by a comment, and keeps a # that does not follow a space', () => {
    expect(parseEnv('A="https://cc.example.com" # mine\nB=a#b\nC=\'x y\' # z\n')).toEqual({ A: 'https://cc.example.com', B: 'a#b', C: 'x y' });
  });

  it('writes values that would not read back as typed with quotes, and refuses line breaks', () => {
    const file = join(tmp(), 'env');
    const values = { A: 'two words # not a comment', B: ' padded ', C: '"quoted"', D: "it's # here", E: 'plain' };
    setEnvValues(file, values);
    expect(parseEnv(readFileSync(file, 'utf8'))).toEqual(values);
    expect(() => setEnvValues(file, { F: 'one\ntwo' })).toThrow(/line break/);
  });

  it('removes lines atomically, leaving no temporary files and the file private', () => {
    const dir = tmp();
    const file = join(dir, 'env');
    setEnvValues(file, { A: '1', B: '2' });
    removeEnvValues(file, ['A']);
    expect(readFileSync(file, 'utf8')).toBe('B=2\n');
    expect(readdirSync(dir)).toEqual(['env']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
