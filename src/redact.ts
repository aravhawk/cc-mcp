const secrets = new Set<string>();

/** Registers an exact secret value that must never appear in logs, errors or tool output. */
export function registerSecret(value: string | undefined): void {
  if (value && value.length >= 8) secrets.add(value);
}

const PATTERNS: Array<[RegExp, string]> = [
  [/\bcc[a-z]_[A-Za-z0-9_-]{20,}/g, '[redacted-token]'],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, '[redacted-key]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]'],
  [/\b(CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)(\s*[=:]\s*)\S+/g, '$1$2[redacted]'],
  [/("?(?:access_token|refresh_token|client_secret|code_verifier|authorization)"?\s*[:=]\s*"?)[^\s",&}]+/gi, '$1[redacted]'],
];

export function redact(text: string): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join('[redacted]');
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

export function safeError(err: unknown): string {
  return redact(err instanceof Error ? err.message : String(err));
}
