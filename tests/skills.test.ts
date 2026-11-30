import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { root } from './helpers.js';

const read = (path: string) => readFileSync(join(root, path), 'utf8');
const skillsDir = join(root, 'skills');
const skillNames = readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

function filesUnder(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? filesUnder(join(dir, d.name), ext) : d.name.endsWith(ext) ? [join(dir, d.name)] : []));
}

const source = filesUnder(join(root, 'src'), '.ts').map((f) => readFileSync(f, 'utf8')).join('\n');
const tools = new Set([...read('src/mcp/tools.ts').matchAll(/tool\(\s*'([a-z_]+)'/g)].map((m) => m[1]!));
const envVars = new Set([
  ...[...source.matchAll(/CC_MCP_[A-Z_]*[A-Z]/g)].map((m) => m[0]),
  ...[...read('src/config.ts').matchAll(/\(\s*'([A-Z][A-Z_]*[A-Z])'/g)].map((m) => `CC_MCP_${m[1]}`),
]);

const cases = (text: string) => new Set([...text.matchAll(/case '([^']+)':/g)].map((m) => m[1]!));
const topLevel = cases(read('src/cli.ts'));
const subcommands: Record<string, Set<string>> = { token: cases(read('src/commands/token.ts')), service: cases(read('src/commands/service.ts')) };
const commandFiles = new Set(['token', 'pair', 'doctor', 'setup', 'service', 'update']);
const flagsOf = (command: string): Set<string> => {
  if (!commandFiles.has(command)) return new Set();
  const text = read(`src/commands/${command}.ts`);
  return new Set([...text.matchAll(/'?([a-z][a-z-]*)'?: \{ type: '(?:string|boolean)'(?:, short: '([a-z])')?/g)].flatMap((m) => [`--${m[1]}`, ...(m[2] ? [`-${m[2]}`] : [])]));
};

/** Inline code spans and fenced code lines: the only places the skills assert names. */
function codeOf(markdown: string): { spans: string[]; lines: string[] } {
  const lines: string[] = [];
  const prose = markdown.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, body: string) => {
    lines.push(...body.split('\n'));
    return '';
  });
  return { spans: [...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!), lines };
}

function frontmatter(text: string): Record<string, string> | undefined {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return undefined;
  return Object.fromEntries(
    match[1]!.split('\n').map((line) => {
      const at = line.indexOf(':');
      return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
    }),
  );
}

describe('agent skills', () => {
  it('ships the intended skills', () => {
    expect(skillNames.sort()).toEqual(['cc-mcp', 'cc-mcp-setup']);
  });

  it.each(skillNames)('%s has valid frontmatter', (name) => {
    const meta = frontmatter(read(`skills/${name}/SKILL.md`));
    expect(meta, 'SKILL.md must open with --- frontmatter ---').toBeDefined();
    expect(Object.keys(meta!).sort()).toEqual(['description', 'name']);
    expect(meta!.name).toBe(name);
    expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(meta!.description!.length).toBeGreaterThan(50);
    expect(meta!.description!.length).toBeLessThanOrEqual(1024);
    expect(meta!.description).not.toMatch(/[<>]/);
  });

  for (const file of filesUnder(skillsDir, '.md')) {
    const rel = relative(root, file);
    const text = readFileSync(file, 'utf8');
    const { spans, lines } = codeOf(text);
    const code = [...spans, ...lines];

    it(`${rel}: relative links resolve`, () => {
      for (const [, target] of text.matchAll(/\]\(((?!https?:)[^)#]+)\)/g)) expect(() => readFileSync(join(file, '..', target!)), target).not.toThrow();
    });

    it(`${rel}: tool calls name real tools`, () => {
      for (const snippet of code) for (const [, name] of snippet.matchAll(/\b([a-z]+(?:_[a-z]+)*)\(\{/g)) expect(tools, `${name}(...)`).toContain(name);
      for (const span of spans) if (/^[a-z]+_(task|tasks|events|message)$/.test(span)) expect(tools, span).toContain(span);
    });

    it(`${rel}: snake_case names exist in src/`, () => {
      const names = new Set([
        ...spans.filter((s) => /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(s)),
        ...lines.flatMap((l) => [...l.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+):/g)].map((m) => m[1]!)),
      ]);
      for (const name of names) expect(source.includes(name), `${name} is not in src/`).toBe(true);
    });

    it(`${rel}: CC_MCP_ variables exist`, () => {
      for (const [name] of text.matchAll(/CC_MCP_[A-Z_]*[A-Z]/g)) expect(envVars, name).toContain(name);
    });

    it(`${rel}: cc-mcp commands and flags exist`, () => {
      for (const snippet of code) {
        const match = /^\s*cc-mcp((?:\s[^#\n]*)?)$/.exec(snippet.replace(/\s+#.*$/, ''));
        if (!match) continue;
        const rest = match[1]!.replace(/<[^>]*>/g, '').trim();
        const [command = 'serve', ...words] = rest.split(/\s+/);
        expect(topLevel, `cc-mcp ${command}`).toContain(command);
        const subs = subcommands[command];
        if (subs) {
          const named = [words[0], ...[...rest.matchAll(/\|\s*([a-z]+)/g)].map((m) => m[1])].filter((w): w is string => !!w && /^[a-z]+$/.test(w));
          for (const sub of named) expect(subs, `cc-mcp ${command} ${sub}`).toContain(sub);
        }
        if (command.startsWith('-')) continue;
        const flags = flagsOf(command);
        for (const [flag] of rest.matchAll(/(?<![\w-])--?[a-z][a-z-]*/g)) expect(flags, `cc-mcp ${command} ${flag}`).toContain(flag);
      }
    });
  }
});
