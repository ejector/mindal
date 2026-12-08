// The Claude plan of the Claude Code that runs `mindal bar report`: what the session bar shows
// (a subscription's limits, an API key's cost). Worked out from Claude's environment, its config
// (`.claude.json`'s `oauthAccount`, `settings.json`'s `apiKeyHelper`) and the status line JSON:
//   1. `CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` / `_FOUNDRY` → that cloud provider;
//   2. `ANTHROPIC_API_KEY` or `apiKeyHelper` → API, unless the status line has `rate_limits`
//      (Claude Code reports limits only for claude.ai subscribers: the key is not in use);
//   3. `oauthAccount.organizationType` (`claude_max` → Max, an unknown `claude_xyz` → Xyz), a
//      `5x`/`20x` from the rate-limit tier, `hasExtraUsageEnabled`;
//   4. otherwise a guess: `rate_limits` present → Subscription, absent → API.
// The config's format is Claude Code's own and may change: anything unexpected falls through to
// the next rule, and `readClaudePlan` never throws.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isObject } from '../core/protocol';
import type { EnvVars } from '../core/shell-env';

export interface ClaudePlan {
  /** Which line of the bar template is used. */
  kind: 'subscription' | 'free' | 'api' | 'cloud';
  /** Shown by `{plan}`: `Max 5x`, `Pro`, `API`, `Bedrock`, … */
  name: string;
  /** The subscription lets Claude go on past its limits, billed as extra usage. */
  extraUsage: boolean;
  /** Where the plan came from: the environment, Claude's config files, or a guess. */
  source: 'config' | 'env' | 'guess';
}

export interface PlanInputs {
  env: EnvVars;
  /** The parsed `.claude.json`, or undefined when absent or unreadable. */
  claudeJson?: unknown;
  /** The parsed `settings.json` of the config folder, or undefined. */
  settings?: unknown;
  /** The status line JSON Claude Code sent. */
  statusLine?: unknown;
}

const CLOUD_PROVIDERS: Array<[variable: string, name: string]> = [
  ['CLAUDE_CODE_USE_BEDROCK', 'Bedrock'],
  ['CLAUDE_CODE_USE_VERTEX', 'Vertex'],
  ['CLAUDE_CODE_USE_FOUNDRY', 'Foundry'],
];

/** Known organization types; any other is named from its words. */
const KNOWN_TYPES: Record<string, string> = {
  claude_pro: 'Pro',
  claude_max: 'Max',
  claude_team: 'Team',
  claude_enterprise: 'Enterprise',
};

/** An environment flag that is set: not empty, `0`, `false`, `no` or `off`. */
function isTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'no' && v !== 'off';
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** `claude_xyz_abc` → `Xyz Abc`; `xyz` → `Xyz`. */
function nameFromType(type: string): string {
  return type
    .replace(/^claude_/i, '')
    .split(/[_\s-]+/)
    .filter((word) => word !== '')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/** The multiplier of a rate-limit tier: `default_claude_max_20x` → `20x`. */
function tierMultiplier(tier: unknown): string | undefined {
  if (typeof tier !== 'string') return undefined;
  const match = /(?<![a-z0-9])(\d+)x(?![a-z0-9])/i.exec(tier);
  return match ? `${match[1]}x` : undefined;
}

/** The plan from the config's `oauthAccount`, or undefined when it has no usable type. */
function planFromAccount(claudeJson: unknown): ClaudePlan | undefined {
  if (!isObject(claudeJson) || !isObject(claudeJson.oauthAccount)) return undefined;
  const account = claudeJson.oauthAccount;
  const type = account.organizationType;
  if (!nonEmptyString(type)) return undefined;
  const lower = type.trim().toLowerCase();
  const extraUsage = account.hasExtraUsageEnabled === true;
  if (lower.includes('free')) return { kind: 'free', name: 'Free', extraUsage, source: 'config' };
  const base = KNOWN_TYPES[lower] ?? nameFromType(lower);
  if (base === '') return undefined;
  const multiplier = tierMultiplier(account.organizationRateLimitTier) ?? tierMultiplier(account.userRateLimitTier);
  return { kind: 'subscription', name: multiplier ? `${base} ${multiplier}` : base, extraUsage, source: 'config' };
}

/** Works out the plan from its inputs (pure). */
export function planFrom({ env, claudeJson, settings, statusLine }: PlanInputs): ClaudePlan {
  for (const [variable, name] of CLOUD_PROVIDERS) {
    if (isTruthy(env[variable])) return { kind: 'cloud', name, extraUsage: false, source: 'env' };
  }
  const hasLimits = isObject(statusLine) && isObject(statusLine.rate_limits);
  if (!hasLimits) {
    if (nonEmptyString(env.ANTHROPIC_API_KEY)) return { kind: 'api', name: 'API', extraUsage: false, source: 'env' };
    if (isObject(settings) && nonEmptyString(settings.apiKeyHelper)) {
      return { kind: 'api', name: 'API', extraUsage: false, source: 'config' };
    }
  }
  const account = planFromAccount(claudeJson);
  if (account) return account;
  return hasLimits
    ? { kind: 'subscription', name: 'Subscription', extraUsage: false, source: 'guess' }
    : { kind: 'api', name: 'API', extraUsage: false, source: 'guess' };
}

/** A JSON file's content, or undefined when it is missing, unreadable or not JSON. */
function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The home folder of the env: `HOME`, else `USERPROFILE`, else this process's. */
function homeOf(env: EnvVars): string {
  return env.HOME || env.USERPROFILE || homedir();
}

/**
 * The plan of the Claude Code whose environment is `env`. The config folder is
 * `CLAUDE_CONFIG_DIR` (resolved against `cwd`) or `<home>/.claude`; `.claude.json` is in
 * `CLAUDE_CONFIG_DIR` when it is set, else in the home folder; `settings.json` is in the config
 * folder. Missing, unreadable or non-JSON files count as absent. Never throws.
 */
export function readClaudePlan(env: EnvVars, statusLine: unknown, cwd = process.cwd()): ClaudePlan {
  try {
    const configVar = env.CLAUDE_CONFIG_DIR;
    const home = configVar ? '' : homeOf(env);
    const configDir = configVar ? resolve(cwd, configVar) : join(home, '.claude');
    const claudeJson = readJson(join(configVar ? configDir : home, '.claude.json'));
    const settings = readJson(join(configDir, 'settings.json'));
    return planFrom({ env, claudeJson, settings, statusLine });
  } catch {
    return planFrom({ env, statusLine });
  }
}
