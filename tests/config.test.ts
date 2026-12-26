import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseConfig } from '../src/config.js';
import { parsePublicUrl } from '../src/util/url.js';

describe('parsePublicUrl', () => {
  it.each([
    ['cc.aravhawk.com', 'https://cc.aravhawk.com'],
    ['  cc.example.com  ', 'https://cc.example.com'],
    ['https://cc.example.com/', 'https://cc.example.com'],
    ['https://cc.example.com/mcp?x=1#y', 'https://cc.example.com'],
    ['HTTPS://CC.Example.com', 'https://cc.example.com'],
    ['cc.example.com:8443/path', 'https://cc.example.com:8443'],
    ['http://localhost:8787', 'http://localhost:8787'],
    ['localhost:8787', 'http://localhost:8787'],
    ['127.0.0.1', 'http://127.0.0.1'],
  ])('accepts %s as %s', (input, expected) => {
    expect(parsePublicUrl(input)).toEqual({ ok: true, url: expected });
  });

  it.each([
    ['', /enter a hostname/],
    ['   ', /enter a hostname/],
    ['cc example.com', /spaces/],
    ['http://cc.example.com', /use https:\/\/cc.example.com/],
    ['http://192.168.1.5:8787', /plain http is only accepted for localhost/],
    ['ftp://cc.example.com', /not ftp:/],
    ['https://user:pw@cc.example.com', /username and password/],
    ['https://', /not a valid/],
    ['http://', /not a valid/],
  ])('rejects %j with a reason', (input, reason) => {
    const parsed = parsePublicUrl(input);
    expect(parsed.ok).toBe(false);
    expect(parsed.ok ? '' : parsed.reason).toMatch(reason);
  });
});

describe('parseConfig', () => {
  it('rejects a version prefix without a release number', () => {
    expect(() => loadConfig({ CC_MCP_PIN_VERSION: 'v' })).toThrow(/CC_MCP_PIN_VERSION/);
    expect(loadConfig({ CC_MCP_PIN_VERSION: 'v1.2.3' }).pinVersion).toBe('1.2.3');
  });

  it('accepts a bare hostname in CC_MCP_PUBLIC_URL, so a value saved by hand still works', () => {
    const { config, problems } = parseConfig({ CC_MCP_PUBLIC_URL: 'cc.aravhawk.com' });
    expect(problems).toEqual([]);
    expect(config.publicUrl).toBe('https://cc.aravhawk.com');
    expect(config.allowedHosts).toContain('cc.aravhawk.com');
  });

  it('reports every bad setting with its key and falls back to defaults', () => {
    const { config, problems } = parseConfig({
      CC_MCP_PUBLIC_URL: 'http://cc.example.com',
      CC_MCP_PORT: 'eighty',
      CC_MCP_TRUST_PROXY: 'maybe',
      CC_MCP_MAX_EFFORT: 'extreme',
      CC_MCP_LOG_LEVEL: 'loud',
      CC_MCP_ALLOWED_ROOTS: 'relative/path',
      CC_MCP_PIN_VERSION: 'latest',
      CC_MCP_MAX_CONCURRENT: '0',
    });
    expect(problems.map((p) => p.key).sort()).toEqual([
      'CC_MCP_ALLOWED_ROOTS',
      'CC_MCP_LOG_LEVEL',
      'CC_MCP_MAX_CONCURRENT',
      'CC_MCP_MAX_EFFORT',
      'CC_MCP_PIN_VERSION',
      'CC_MCP_PORT',
      'CC_MCP_PUBLIC_URL',
      'CC_MCP_TRUST_PROXY',
    ]);
    expect(problems.find((p) => p.key === 'CC_MCP_PORT')!.message).toContain('"eighty"');
    expect(problems.find((p) => p.key === 'CC_MCP_PUBLIC_URL')!.message).toContain('https://cc.example.com');
    expect(config).toMatchObject({ port: 8787, trustProxy: false, maxEffort: 'high', logLevel: 'info', maxConcurrent: 2, allowedRoots: [] });
    expect(config.publicUrl).toBeUndefined();
  });

  it('checks settings that depend on each other', () => {
    expect(parseConfig({ CC_MCP_OAUTH: 'true' }).problems.map((p) => p.key)).toEqual(['CC_MCP_OAUTH']);
    expect(parseConfig({ CC_MCP_DEFAULT_MINUTES: '60', CC_MCP_MAX_MINUTES: '30' }).problems.map((p) => p.key)).toEqual(['CC_MCP_MAX_MINUTES']);
    expect(parseConfig({ CC_MCP_OAUTH: 'true', CC_MCP_PUBLIC_URL: 'cc.example.com' }).problems).toEqual([]);
  });

  it('normalises origins and rejects host lists that are not bare hostnames', () => {
    expect(parseConfig({ CC_MCP_ALLOWED_ORIGINS: 'https://app.example.com/, http://localhost:3000' }).config.allowedOrigins).toEqual(['https://app.example.com', 'http://localhost:3000']);
    expect(parseConfig({ CC_MCP_ALLOWED_HOSTS: 'Pi.Local, cc.example.com' }).config.allowedHosts).toEqual(expect.arrayContaining(['pi.local', 'cc.example.com']));
    const bad = parseConfig({ CC_MCP_ALLOWED_ORIGINS: 'app.example.com', CC_MCP_ALLOWED_HOSTS: 'https://cc.example.com', CC_MCP_REPO_URL_HOSTS: 'github.com/aravhawk' });
    expect(bad.problems.map((p) => p.key).sort()).toEqual(['CC_MCP_ALLOWED_HOSTS', 'CC_MCP_ALLOWED_ORIGINS', 'CC_MCP_REPO_URL_HOSTS']);
  });

  it('takes whole numbers where only whole numbers make sense', () => {
    const { problems } = parseConfig({ CC_MCP_PORT: '8787.5', CC_MCP_MAX_CONCURRENT: '2.5', CC_MCP_DEFAULT_MINUTES: '30.5' });
    expect(problems.map((p) => p.key).sort()).toEqual(['CC_MCP_DEFAULT_MINUTES', 'CC_MCP_MAX_CONCURRENT', 'CC_MCP_PORT']);
    expect(problems[0]!.message).toContain('whole number');
    expect(parseConfig({ CC_MCP_MAX_BUDGET_USD: '2.5' }).config.maxBudgetUsd).toBe(2.5);
  });

  it('rejects a default model that the allowlist would refuse, and a bind address with a scheme', () => {
    const { problems } = parseConfig({ CC_MCP_ALLOWED_MODELS: 'sonnet', CC_MCP_HOST: 'http://0.0.0.0' });
    expect(problems.map((p) => p.key).sort()).toEqual(['CC_MCP_DEFAULT_MODEL', 'CC_MCP_HOST']);
    expect(parseConfig({ CC_MCP_ALLOWED_MODELS: 'sonnet', CC_MCP_DEFAULT_MODEL: 'sonnet', CC_MCP_HOST: '::' }).problems).toEqual([]);
  });

  it('treats an empty value as unset', () => {
    expect(parseConfig({ CC_MCP_PUBLIC_URL: '', CC_MCP_PORT: ' ' }).problems).toEqual([]);
  });

  it('loadConfig stays strict and names the key', () => {
    expect(() => loadConfig({ CC_MCP_PORT: '99999' })).toThrow(ConfigError);
    try {
      loadConfig({ CC_MCP_PORT: '99999' });
    } catch (err) {
      expect((err as ConfigError).key).toBe('CC_MCP_PORT');
    }
  });
});
