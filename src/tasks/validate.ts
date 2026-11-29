import { defaultEffort, EFFORTS, modelAllowed, type Config, type Effort } from '../config.js';
import { UserError } from '../errors.js';

const TAG_SHAPE = /^[A-Za-z0-9._:-]{1,32}$/;
export const MAX_TAGS = 10;

export function validateName(name: string): string | undefined {
  const trimmed = name.trim();
  if (trimmed.length > 80) throw new UserError('name must be at most 80 characters');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new UserError('name must not contain control characters');
  return trimmed || undefined;
}

export function validateTags(tags: string[] = []): string[] {
  const unique = [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
  if (unique.length > MAX_TAGS) throw new UserError(`at most ${MAX_TAGS} tags are allowed`);
  for (const tag of unique) {
    if (!TAG_SHAPE.test(tag)) throw new UserError(`invalid tag "${tag}" (use 1-32 characters of letters, digits, . _ : -)`);
  }
  return unique;
}

export interface RunLimits {
  model: string;
  effort: Effort;
  maxMinutes: number;
  maxBudgetUsd?: number;
}

/** Applies server defaults and rejects anything above the operator's ceilings. */
export function resolveLimits(
  config: Config,
  input: { model?: string; effort?: string; max_minutes?: number; max_budget_usd?: number },
): RunLimits {
  const model = input.model ?? config.defaultModel;
  if (!modelAllowed(config, model)) throw new UserError(`model "${model}" is not allowed (allowed: ${config.allowedModels.join(', ')})`);

  const effort = input.effort ?? defaultEffort(config);
  if (!(EFFORTS as readonly string[]).includes(effort)) throw new UserError(`effort must be one of ${EFFORTS.join(', ')}`);
  if (EFFORTS.indexOf(effort as Effort) > EFFORTS.indexOf(config.maxEffort)) {
    throw new UserError(`effort "${effort}" exceeds this server's limit (${config.maxEffort})`);
  }

  const maxMinutes = input.max_minutes ?? config.defaultMinutes;
  if (!Number.isInteger(maxMinutes) || maxMinutes < 1 || maxMinutes > config.maxMinutes) {
    throw new UserError(`max_minutes must be an integer between 1 and ${config.maxMinutes}`);
  }

  const maxBudgetUsd = input.max_budget_usd ?? config.maxBudgetUsd;
  if (maxBudgetUsd !== undefined && (!(maxBudgetUsd > 0) || (config.maxBudgetUsd !== undefined && maxBudgetUsd > config.maxBudgetUsd))) {
    throw new UserError(`max_budget_usd must be greater than 0${config.maxBudgetUsd === undefined ? '' : ` and at most ${config.maxBudgetUsd}`}`);
  }
  return { model, effort: effort as Effort, maxMinutes, maxBudgetUsd };
}
