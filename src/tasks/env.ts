const BASE_ALLOW = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TZ', 'TMPDIR', 'TERM',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
];

/**
 * Builds the environment handed to the runner and to Claude Code. Only allowlisted names pass through,
 * so server secrets (CC_MCP_*, cloud credentials, ANTHROPIC_API_KEY unless opted in) never reach a task.
 */
export function buildChildEnv(source: NodeJS.ProcessEnv, extra: string[] = []): Record<string, string> {
  const allow = new Set([...BASE_ALLOW, ...extra]);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (key.startsWith('CC_MCP_')) continue;
    if (allow.has(key) || key.startsWith('LC_')) env[key] = value;
  }
  env.NO_COLOR = '1';
  return env;
}
