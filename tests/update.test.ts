import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { version as cliVersion } from '../src/version.js';
import { describe, expect, it } from 'vitest';
import { planUpdate } from '../src/commands/update.js';
import type { ExecResult, ServiceBackend } from '../src/service/backend.js';
import { applyUpdate } from '../src/update/apply.js';
import { systemExec } from '../src/service/system.js';
import { appPaths, detectInstall, pointCurrent, readState, updateState } from '../src/update/install.js';
import { gitSource, npmSource, verifyProvenance, type ReleaseSource } from '../src/update/sources.js';
import { compareVersions, isStable } from '../src/util/version.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'cc-mcp-upd-')));
const REPO = 'https://github.com/aravhawk/cc-mcp';

const integrityOf = (seed: string) => 'sha512-' + createHash('sha512').update(seed).digest('base64');
const attestation = (integrity: string, repository = REPO, { name = '%40aravhawk/cc-mcp', version = '1.0.1', path = '.github/workflows/publish.yml' } = {}) => {
  const statement = {
    subject: [{ name: `pkg:npm/${name}@${version}`, digest: { sha512: Buffer.from(integrity.slice(7), 'base64').toString('hex') } }],
    predicate: { buildDefinition: { externalParameters: { workflow: { repository, path } } } },
  };
  return { attestations: [{ predicateType: 'https://slsa.dev/provenance/v1', bundle: { dsseEnvelope: { payload: Buffer.from(JSON.stringify(statement)).toString('base64') } } }] };
};

describe('versions', () => {
  it('orders versions and accepts only plain releases on the stable channel', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0);
    expect(isStable('1.2.3')).toBe(true);
    expect(isStable('1.2.3-rc.1')).toBe(false);
    expect(isStable('v1.2')).toBe(false);
  });
});

describe('provenance', () => {
  const integrity = integrityOf('tarball');
  it('accepts an attestation for this tarball built from this repository', () => {
    expect(() => verifyProvenance(attestation(integrity), integrity, REPO + '.git', '1.0.1')).not.toThrow();
  });
  it('rejects a different tarball, a different repository and a missing attestation', () => {
    expect(() => verifyProvenance(attestation(integrityOf('other')), integrity, REPO, '1.0.1')).toThrow(/does not match/);
    expect(() => verifyProvenance(attestation(integrity, 'https://github.com/evil/cc-mcp'), integrity, REPO, '1.0.1')).toThrow(/evil/);
    expect(() => verifyProvenance({ attestations: [] }, integrity, REPO, '1.0.1')).toThrow(/no SLSA provenance/);
  });
  it('rejects the right bytes under another package name or version, and another workflow', () => {
    expect(() => verifyProvenance(attestation(integrity, REPO, { name: '%40evil/cc-mcp' }), integrity, REPO, '1.0.1')).toThrow(/does not match the published tarball of pkg:npm\/%40aravhawk\/cc-mcp@1\.0\.1/);
    expect(() => verifyProvenance(attestation(integrity, REPO, { name: 'cc-mcp' }), integrity, REPO, '1.0.1')).toThrow(/does not match/);
    expect(() => verifyProvenance(attestation(integrity, REPO, { version: '1.0.0' }), integrity, REPO, '1.0.1')).toThrow(/does not match/);
    expect(() => verifyProvenance(attestation(integrity, REPO, { path: '.github/workflows/other.yml' }), integrity, REPO, '1.0.1')).toThrow(/built by \.github\/workflows\/other\.yml, expected \.github\/workflows\/publish\.yml/);
  });
});

describe('npm source', () => {
  function registry(opts: { attested?: boolean; installedIntegrity?: string; auditCode?: number; repository?: string } = {}) {
    const integrity = integrityOf('tarball');
    const doc = { version: '1.0.1', dist: { integrity, ...(opts.attested === false ? {} : { attestations: { url: 'https://registry.example/att' } }) } };
    const calls: string[] = [];
    const exec = async (cmd: string, args: string[], o?: { cwd?: string }): Promise<ExecResult> => {
      calls.push([cmd, ...args].join(' '));
      if (args[0] === 'config') return { code: 0, stdout: 'https://registry.example/\n', stderr: '' };
      if (args[0] === 'install') {
        const prefix = args[args.indexOf('--prefix') + 1]!;
        mkdirSync(join(prefix, 'node_modules/@aravhawk/cc-mcp/dist'), { recursive: true });
        writeFileSync(join(prefix, 'node_modules/@aravhawk/cc-mcp/dist/cli.js'), '');
        writeFileSync(join(prefix, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/@aravhawk/cc-mcp': { integrity: opts.installedIntegrity ?? integrity } } }));
      }
      if (args[0] === 'audit') return { code: opts.auditCode ?? 0, stdout: '', stderr: o?.cwd ? '' : 'no cwd' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const fetchStub = (async (url: string) => {
      if (url.endsWith('/att')) return Response.json(attestation(integrity, opts.repository));
      if (url.startsWith('https://registry.example/@aravhawk%2fcc-mcp/') && (url.endsWith('/latest') || url.endsWith('/1.0.1'))) return Response.json(doc);
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    return { source: npmSource({ exec, repository: REPO, fetch: fetchStub }), calls };
  }

  it('reports the latest stable version', async () => {
    expect(await registry().source.latest()).toBe('1.0.1');
  });

  it('installs without scripts into a staging prefix and verifies hash, signatures and provenance', async () => {
    const { source, calls } = registry();
    const dir = join(tmp(), 'stage');
    expect(await source.stage('1.0.1', dir)).toBe(join(dir, 'node_modules/@aravhawk/cc-mcp'));
    expect(calls.find((c) => c.startsWith('npm install'))).toContain('--ignore-scripts');
    expect(calls).toContain('npm audit signatures');
  });

  it.each([
    ['no provenance', { attested: false }, /no provenance/],
    ['a tarball that differs from the registry hash', { installedIntegrity: integrityOf('tampered') }, /integrity/],
    ['failing signature verification', { auditCode: 1 }, /audit signatures failed/],
    ['provenance from another repository', { repository: 'https://github.com/evil/cc-mcp' }, /evil/],
  ])('refuses a release with %s', async (_name, opts, message) => {
    await expect(registry(opts).source.stage('1.0.1', join(tmp(), 'stage'))).rejects.toThrow(message);
  });
});

describe('git source', () => {
  it('picks the highest stable v-tag and ignores prereleases and other refs', async () => {
    const exec = async (): Promise<ExecResult> => ({
      code: 0,
      stderr: '',
      stdout: ['a refs/tags/v1.0.9', 'b refs/tags/v1.0.10', 'c refs/tags/v1.1.0-rc.1', 'd refs/tags/nightly', 'e refs/tags/v1.0.1'].join('\n'),
    });
    expect(await gitSource({ exec, origin: 'https://github.com/aravhawk/cc-mcp' }).latest()).toBe('1.0.10');
  });

  it('clones the tag shallowly, installs from the lockfile and builds', async () => {
    const calls: string[] = [];
    const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
      calls.push([cmd, ...args].join(' '));
      if (args[0] === 'clone') {
        const dir = args.at(-1)!;
        mkdirSync(join(dir, 'dist'), { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@aravhawk/cc-mcp', version: '1.0.1' }));
        writeFileSync(join(dir, 'dist/cli.js'), '');
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const dir = join(tmp(), 'stage');
    expect(await gitSource({ exec, origin: 'https://example.com/r.git' }).stage('1.0.1', dir)).toBe(dir);
    expect(calls[0]).toBe('pnpm --version');
    expect(calls[1]).toContain('clone --quiet --depth 1 --branch v1.0.1');
    expect(calls.slice(2).map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual(['pnpm install', 'pnpm run', 'pnpm prune']);
    expect(calls).toContain('pnpm install --frozen-lockfile --ignore-scripts');
    expect(calls.some((c) => c.startsWith('npm '))).toBe(false);
  });

  it('says how to get pnpm, and clones nothing, when it is missing', async () => {
    const calls: string[] = [];
    const exec = async (cmd: string, args: string[]): Promise<ExecResult> => {
      calls.push([cmd, ...args].join(' '));
      return cmd === 'pnpm' ? { code: 127, stdout: '', stderr: 'spawn pnpm ENOENT' } : { code: 0, stdout: '', stderr: '' };
    };
    await expect(gitSource({ exec, origin: 'x' }).stage('1.0.1', join(tmp(), 's'))).rejects.toThrow(/pnpm is required.*corepack enable/);
    expect(calls).toEqual(['pnpm --version']);
  });

  it('refuses a tag whose package.json disagrees with it', async () => {
    const exec = async (_cmd: string, args: string[]): Promise<ExecResult> => {
      if (args[0] === 'clone') {
        const dir = args.at(-1)!;
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@aravhawk/cc-mcp', version: '9.9.9' }));
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    await expect(gitSource({ exec, origin: 'x' }).stage('1.0.1', join(tmp(), 's'))).rejects.toThrow(/contains @aravhawk\/cc-mcp@9.9.9/);
  });
});

describe('applyUpdate', () => {
  function setup(opts: { stageFails?: boolean } = {}) {
    const home = tmp();
    const paths = appPaths(home);
    const old = join(home, 'old-release');
    mkdirSync(old, { recursive: true });
    const events: string[] = [];
    const stub: ReleaseSource = {
      latest: async () => '2.0.0',
      stage: async (version, dir) => {
        if (opts.stageFails) throw new Error('verification failed');
        mkdirSync(join(dir, 'pkg'), { recursive: true });
        writeFileSync(join(dir, 'pkg', 'version'), version);
        return join(dir, 'pkg');
      },
    };
    const backend = { restart: async () => void events.push('restart') } as unknown as ServiceBackend;
    const audit = { log: (event: string) => void events.push(event) };
    return { home, paths, old, events, stub, backend, audit };
  }
  const deps = (s: ReturnType<typeof setup>, healthy: () => Promise<boolean>) => ({
    paths: s.paths, source: s.stub, backend: s.backend, audit: s.audit, say: () => undefined,
    config: { host: '127.0.0.1', port: 0, dataDir: s.home }, healthy,
  });

  it('protects the current release if another updater already installed the planned version', async ({ onTestFinished }) => {
    const s = setup();
    onTestFinished(() => rm(s.home, { recursive: true, force: true }));
    const current = join(s.paths.releases, '2.0.0', 'pkg');
    mkdirSync(current, { recursive: true });
    writeFileSync(join(current, 'marker'), 'original build');
    await pointCurrent(s.paths, current);
    await expect(applyUpdate(deps(s, async () => true), '2.0.0')).rejects.toThrow(/already current/);
    expect(await readFile(join(current, 'marker'), 'utf8')).toBe('original build');
    expect(s.events).toEqual([]);
  });

  it('swaps the link, restarts, and keeps the previous release for rollback', async () => {
    const s = setup();
    await pointCurrent(s.paths, s.old);
    expect(await applyUpdate(deps(s, async () => true), '2.0.0')).toBe('updated');
    expect(readlinkSync(s.paths.current)).toBe(join(s.paths.releases, '2.0.0', 'pkg'));
    expect((await readState(s.paths)).previous).toBe(s.old);
    expect(s.events).toEqual(['restart', 'update_applied']);
    expect(await readdir(s.paths.releases)).toEqual(['2.0.0']);
  });

  it('rolls back to the previous release when the new one is not healthy, and remembers the failure', async () => {
    const s = setup();
    await pointCurrent(s.paths, s.old);
    let calls = 0;
    expect(await applyUpdate(deps(s, async () => ++calls > 1), '2.0.0')).toBe('rolled_back');
    expect(readlinkSync(s.paths.current)).toBe(s.old);
    expect(s.events).toEqual(['restart', 'restart', 'update_rolled_back']);
    expect((await readState(s.paths)).failed).toMatchObject({ version: '2.0.0' });
  });

  it('leaves the running version alone when verification fails', async () => {
    const s = setup({ stageFails: true });
    await pointCurrent(s.paths, s.old);
    await expect(applyUpdate(deps(s, async () => true), '2.0.0')).rejects.toThrow('verification failed');
    expect(readlinkSync(s.paths.current)).toBe(s.old);
    expect(s.events).toEqual(['update_rejected']);
    expect(existsSync(s.paths.releases) ? await readdir(s.paths.releases) : []).toEqual([]);
  });

  it('says so when the previous release does not come back either', async () => {
    const s = setup();
    await pointCurrent(s.paths, s.old);
    const said: string[] = [];
    expect(await applyUpdate({ ...deps(s, async () => false), say: (m: string) => void said.push(m) }, '2.0.0')).toBe('rolled_back');
    expect(said.join('\n')).toContain('previous version is not answering either');
  });

  it('refuses anything but a plain version before touching the disk', async () => {
    const s = setup();
    await pointCurrent(s.paths, s.old);
    mkdirSync(join(s.home, 'data'));
    for (const version of ['../../data', 'latest', '1.2']) {
      await expect(applyUpdate(deps(s, async () => true), version)).rejects.toThrow('not a release version');
    }
    expect(existsSync(join(s.home, 'data'))).toBe(true);
    expect(readlinkSync(s.paths.current)).toBe(s.old);
  });

  it('does not run two updates at once', async () => {
    const s = setup();
    await pointCurrent(s.paths, s.old);
    let release!: () => void;
    const gate = new Promise<boolean>((resolve) => (release = () => resolve(true)));
    const first = applyUpdate(deps(s, () => gate), '2.0.0');
    await new Promise((r) => setTimeout(r, 100));
    await expect(applyUpdate(deps(s, async () => true), '2.0.0')).rejects.toThrow('another update is already running');
    release();
    await first;
  });
});

describe('planUpdate', () => {
  it('checks updates and downgrades against the installed service even with an older CLI', async ({ onTestFinished }) => {
    const home = tmp();
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const paths = appPaths(home);
    const origin = join(home, 'origin.git');
    execFileSync('git', ['init', '--quiet', '--bare', origin]);
    await updateState(paths, (s) => void (s.install = { kind: 'git', origin }));
    const installed = join(paths.releases, '99.0.0');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'package.json'), JSON.stringify({ version: '99.0.0' }));
    await pointCurrent(paths, installed);
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const check = (to: string) => execFileSync(process.execPath, [cli, 'update', '--check', '--to', to], {
      env: { PATH: process.env.PATH, HOME: home, CC_MCP_HOME: home }, encoding: 'utf8',
    });
    expect(check('99.0.0')).toContain('nothing (already running it)');
    const rollback = check(cliVersion);
    expect(rollback).toContain('running  99.0.0');
    expect(rollback).toContain(`next     ${cliVersion}`);
  });

  const plan = async (opts: { latest?: string; running?: string; pin?: string; to?: string; auto?: boolean; failed?: string }) => {
    const paths = appPaths(tmp());
    if (opts.failed) await updateState(paths, (s) => void (s.failed = { version: opts.failed!, at: 'now', reason: 'unhealthy' }));
    const source: ReleaseSource = { latest: async () => opts.latest, stage: async () => '' };
    return planUpdate({ pinVersion: opts.pin }, paths, source, { to: opts.to, auto: opts.auto ?? false, running: opts.running ?? '1.2.0' });
  };

  it('targets the latest release when it is newer', async () => {
    expect(await plan({ latest: '1.3.0' })).toMatchObject({ target: '1.3.0' });
  });
  it('does nothing when current, ahead, or nothing is published', async () => {
    expect((await plan({ latest: '1.2.0' })).target).toBeUndefined();
    expect((await plan({ latest: '1.1.0' })).target).toBeUndefined();
    expect((await plan({})).reason).toContain('no release');
  });
  it('converges on a pinned version, even an older one, and ignores newer releases', async () => {
    expect((await plan({ latest: '2.0.0', pin: '1.0.0' })).target).toBe('1.0.0');
    expect((await plan({ latest: '2.0.0', pin: '1.2.0' })).target).toBeUndefined();
  });
  it('skips a version that already failed its health check, unless asked explicitly', async () => {
    expect((await plan({ latest: '1.3.0', failed: '1.3.0', auto: true })).target).toBeUndefined();
    expect((await plan({ latest: '1.3.0', failed: '1.3.0', auto: false, to: '1.3.0' })).target).toBe('1.3.0');
  });
});

describe('detectInstall', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });

  it('treats a package under node_modules as npm even inside a git checkout, and needs the checkout root for git', async () => {
    const home = tmp();
    git(home, 'init', '-q');
    git(home, 'remote', 'add', 'origin', 'https://example.com/dotfiles.git');
    const npmRoot = join(home, '.npm-global', 'lib', 'node_modules', '@aravhawk', 'cc-mcp');
    const copied = join(home, 'apps', 'cc-mcp');
    mkdirSync(npmRoot, { recursive: true });
    mkdirSync(copied, { recursive: true });
    expect(await detectInstall(npmRoot, systemExec)).toEqual({ kind: 'npm' });
    const unscopedRoot = join(home, 'pnpm', 'node_modules', 'cc-mcp');
    mkdirSync(unscopedRoot, { recursive: true });
    expect(await detectInstall(unscopedRoot, systemExec)).toEqual({ kind: 'npm' });
    expect(await detectInstall(copied, systemExec)).toEqual({ kind: 'unknown' });
    expect(await detectInstall(home, systemExec)).toEqual({ kind: 'git', origin: 'https://example.com/dotfiles.git' });
  });
});
