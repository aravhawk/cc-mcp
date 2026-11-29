import { mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnvFile, parseEnv, setEnvValues } from '../src/envfile.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-env-')));

describe('env file', () => {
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
