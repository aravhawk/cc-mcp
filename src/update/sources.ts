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

const PACKAGE = '@aravhawk/cc-mcp';
/** npm writes a scoped name into the provenance subject (a package URL) with the leading @ percent-encoded. */
const provenanceSubject = (version: string): string => 'pkg:npm/' + PACKAGE.replace(/^@/, '%40') + '@' + version;
const NPM_FLAGS = ['--ignore-scripts', '--no-audit', '--no-fund'];
/** Where the npm package's trusted publisher is bound: the attestation must come from this workflow file. */
export const PUBLISH_WORKFLOW = '.github/workflows/publish.yml';

/** Source installs are built with the pnpm that the checkout pins (packageManager), which corepack provides. */
export async function requirePnpm(exec: Exec): Promise<void> {
  const found = await exec('pnpm', ['--version']).catch(() => undefined);
  if (found?.code !== 0) throw new UserError('pnpm is required to update an install from source, and it was not found. Run "corepack enable" (it ships with Node), or "npm i -g pnpm", then update again.');
}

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
 * Ties the registry's signed provenance to this exact package, version and tarball, and to this repository's publish
 * workflow. The signatures themselves are checked by "npm audit signatures"; this checks that what they vouch for is
 * what we are about to run.
 */
export function verifyProvenance(doc: Attestations, integrity: string, repository: string, version: string): void {
  const entry = doc.attestations?.find((a) => a.predicateType?.startsWith('https://slsa.dev/provenance/'));
  const payload = entry?.bundle?.dsseEnvelope?.payload;
  if (!payload) throw new UserError('no SLSA provenance attestation for this release');
  const statement = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as {
    subject?: Array<{ name?: string; digest?: { sha512?: string } }>;
    predicate?: { buildDefinition?: { externalParameters?: { workflow?: { repository?: string; path?: string } } } };
  };
  const expectedDigest = Buffer.from(integrity.replace(/^sha512-/, ''), 'base64').toString('hex');
  const expectedName = provenanceSubject(version);
  if (!statement.subject?.some((s) => s.name === expectedName && s.digest?.sha512 === expectedDigest)) throw new UserError(`provenance does not match the published tarball of ${expectedName}`);
  const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow;
  const built = workflow?.repository?.replace(/\.git$/, '');
  if (built !== repository.replace(/\.git$/, '')) throw new UserError(`provenance says the release was built from ${built ?? 'an unknown repository'}, expected ${repository}`);
  if (workflow?.path !== PUBLISH_WORKFLOW) throw new UserError(`provenance says the release was built by ${workflow?.path ?? 'an unknown workflow'}, expected ${PUBLISH_WORKFLOW}`);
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
    const res = await get(`${registry}${PACKAGE.replace('/', '%2f')}/${tag}`, { signal: AbortSignal.timeout(15_000) });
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
      verifyProvenance((await res.json()) as Attestations, doc.dist.integrity, repository, version);
      return requireBuilt(join(dir, 'node_modules', PACKAGE));
    },
  };
}

/**
 * From-source installs follow v-tags on the checkout's own origin. Authenticity is the origin over TLS plus the lockfile
 * (a frozen pnpm lockfile verifies every dependency hash); git has no provenance equivalent, and tags are not required to be signed.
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
      await requirePnpm(exec);
      await run(exec, 'git', ['clone', '--quiet', '--depth', '1', '--branch', `v${version}`, '--', origin, dir]);
      const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (pkg.name !== PACKAGE || pkg.version !== version) throw new UserError(`tag v${version} contains ${pkg.name}@${pkg.version}`);
      await run(exec, 'pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], dir);
      await run(exec, 'pnpm', ['run', 'build'], dir);
      await run(exec, 'pnpm', ['prune', '--prod', '--ignore-scripts'], dir);
      return requireBuilt(dir);
    },
  };
}
