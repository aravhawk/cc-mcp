import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { redact } from './redact.js';

const DROP_KEYS = new Set([
  'token',
  'authorization',
  'secret',
  'client_secret',
  'code',
  'code_verifier',
  'password',
  'access_token',
  'refresh_token',
]);
const MAX_FIELD = 500;
const ROTATE_BYTES = 10 * 1024 * 1024;

export type AuditFields = Record<string, unknown>;

export interface Audit {
  log(event: string, fields?: AuditFields): void;
}

export const noopAudit: Audit = { log: () => undefined };

/** Append-only JSONL audit trail. It records who did what, never credential values. */
export class AuditLog implements Audit {
  private writes = 0;

  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  }

  log(event: string, fields: AuditFields = {}): void {
    const entry = { ts: new Date().toISOString(), event, ...fields };
    const line = JSON.stringify(entry, (key, value: unknown) => {
      if (DROP_KEYS.has(key)) return undefined;
      if (typeof value === 'string') return redact(value).slice(0, MAX_FIELD);
      return value;
    });
    try {
      this.rotateIfNeeded();
      appendFileSync(this.file, line + '\n', { mode: 0o600 });
    } catch {
      process.stderr.write(line + '\n');
    }
  }

  private rotateIfNeeded(): void {
    if (++this.writes % 100 !== 1) return;
    try {
      if (statSync(this.file).size > ROTATE_BYTES) renameSync(this.file, `${this.file}.1`);
    } catch {
      /* file does not exist yet */
    }
  }
}
