import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UserError } from '../errors.js';
import type { Exec } from '../service/backend.js';
import { ensureDir, readJson } from '../util/fs.js';
import { compareVersions, isStable } from '../util/version.js';

export interface ReleaseSource {
  /** Newest stable version, or undefined when nothing has been released. */
  latest(): Promise<string | undefined>;
  /** Installs and verifies a release inside dir and returns its package root. Throws unless every check passes. */
  stage(version: string, dir: string): Promise<string>;
}

const PACKAGE = 'cc-mcp';
const NPM_FLAGS = ['--ignore-scripts', '--no-audit', '--no-fund'];

async function run(exec: Exec, cmd: string, args: string[], cwd?: string): Promise<string> {
  const result = await exec(cmd, args, { cwd, timeoutMs: 600_000 });
  if (result.code !== 0) throw new UserError(`${cmd} ${args.slice(0, 2).join(' ')} failed: ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
  return result.stdout;
}

function requireBuilt(root: string): string {
  if (!existsSync(join(root, 'dist', 'cli.js'))) throw new UserError('release is missing dist/cli.js');
  return root;
}

interface Attestations {
  attestations?: Array<{ predicateType?: string; bundle?: { dsseEnvelope?: { payload?: string } } }>;
}

/**
 * Ties the registry's signed provenance to this exact tarball and to this repository. The signatures themselves are
 * checked by "npm audit signatures"; this checks that what they vouch for is what we are about to run.
 */
export function verifyProvenance(doc: Attestations, integrity: string, repository: string): void {
  const entry = doc.attestations?.find((a) => a.predicateType?.startsWith('https://slsa.dev/provenance/'));
  const payload = entry?.bundle?.dsseEnvelope?.payload;
  if (!payload) throw new UserError('no SLSA provenance attestation for this release');
  const statement = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as {
    subject?: Array<{ digest?: { sha512?: string } }>;
    predicate?: { buildDefinition?: { externalParameters?: { workflow?: { repository?: string } } } };
  };
  const expectedDigest = Buffer.from(integrity.replace(/^sha512-/, ''), 'base64').toString('hex');
  if (!statement.subject?.some((s) => s.digest?.sha512 === expectedDigest)) throw new UserError('provenance does not match the published tarball');
  const built = statement.predicate?.buildDefinition?.externalParameters?.workflow?.repository?.replace(/\.git$/, '');
  if (built !== repository.replace(/\.git$/, '')) throw new UserError(`provenance says the release was built from ${built ?? 'an unknown repository'}, expected ${repository}`);
}

interface VersionDoc {
  version: string;
  dist: { integrity: string; attestations?: { url: string } };
}

export function npmSource(deps: { exec: Exec; repository: string; fetch?: typeof fetch }): ReleaseSource {
  const { exec, repository } = deps;
  const get = deps.fetch ?? fetch;

  const versionDoc = async (tag: string): Promise<VersionDoc | undefined> => {
    const registry = (await run(exec, 'npm', ['config', 'get', 'registry'])).trim().replace(/\/?$/, '/');
    const res = await get(`${registry}${PACKAGE}/${tag}`, { signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new UserError(`registry answered ${res.status}`);
    return (await res.json()) as VersionDoc;
  };

  return {
    async latest() {
      const doc = await versionDoc('latest');
      return doc && isStable(doc.version) ? doc.version : undefined;
    },

    async stage(version, dir) {
      const doc = await versionDoc(version);
      if (!doc) throw new UserError(`${PACKAGE}@${version} is not on the registry`);
      const attestationUrl = doc.dist.attestations?.url;
      if (!attestationUrl) throw new UserError(`${PACKAGE}@${version} has no provenance attestation; refusing to install it`);

      await ensureDir(dir);
      await writeFile(join(dir, 'package.json'), '{"private":true}\n');
      await run(exec, 'npm', ['install', '--prefix', dir, ...NPM_FLAGS, '--save-exact', `${PACKAGE}@${version}`]);

      const lock = await readJson<{ packages?: Record<string, { integrity?: string }> }>(join(dir, 'package-lock.json'));
      if (lock?.packages?.[`node_modules/${PACKAGE}`]?.integrity !== doc.dist.integrity) throw new UserError('installed tarball does not match the registry integrity hash');
      await run(exec, 'npm', ['audit', 'signatures'], dir);

      const res = await get(attestationUrl, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new UserError(`could not fetch the provenance attestation (${res.status})`);
      verifyProvenance((await res.json()) as Attestations, doc.dist.integrity, repository);
      return requireBuilt(join(dir, 'node_modules', PACKAGE));
    },
  };
}

/**
 * From-source installs follow v-tags on the checkout's own origin. Authenticity is the origin over TLS plus the lockfile
 * (npm ci verifies every dependency hash); git has no provenance equivalent, and tags are not required to be signed.
 */
export function gitSource(deps: { exec: Exec; origin: string }): ReleaseSource {
  const { exec, origin } = deps;
  return {
    async latest() {
      const refs = await run(exec, 'git', ['ls-remote', '--tags', '--refs', origin]);
      const versions = [...refs.matchAll(/refs\/tags\/v(\d+\.\d+\.\d+)$/gm)].map((m) => m[1]!);
      return versions.sort(compareVersions).at(-1);
    },

    async stage(version, dir) {
      await run(exec, 'git', ['clone', '--quiet', '--depth', '1', '--branch', `v${version}`, '--', origin, dir]);
      const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (pkg.name !== PACKAGE || pkg.version !== version) throw new UserError(`tag v${version} contains ${pkg.name}@${pkg.version}`);
      await run(exec, 'npm', ['ci', ...NPM_FLAGS], dir);
      await run(exec, 'npm', ['run', 'build'], dir);
      await run(exec, 'npm', ['prune', '--omit=dev', ...NPM_FLAGS], dir);
      return requireBuilt(dir);
    },
  };
}
