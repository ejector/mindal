// The Claude plan of the Claude Code that runs `mindal bar report`: what the session bar shows
// (a subscription's limits, an API key's cost). Worked out from Claude's environment, its config
// (`.claude.json`'s `oauthAccount` and `primaryApiKey`, `settings.json`'s `apiKeyHelper`) and the
// status line JSON:
//   1. `CLAUDE_CODE_USE_BEDROCK` / `_VERTEX` / `_FOUNDRY` → that cloud provider;
//   2. `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, the user settings' `apiKeyHelper` or
//      `.claude.json`'s `primaryApiKey` (an Anthropic Console login) → API, unless the status
//      line has `rate_limits` (Claude Code reports limits only for claude.ai subscribers: the key
//      is not in use);
//   3. `oauthAccount.organizationType` (`claude_max` → Max, an unknown `claude_xyz` → Xyz), a
//      `5x`/`20x` from the rate-limit tier, `hasExtraUsageEnabled`;
//   4. otherwise a guess: `rate_limits` present → Subscription, absent → API.
// The config's format is Claude Code's own and may change: anything unexpected falls through to
// the next rule, and `readClaudePlan` never throws. The files are read only when the environment
// does not decide the plan.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isObject } from '../core/protocol';
import type { EnvVars } from '../core/shell-env';
import { claudeConfigDir, claudeHome } from './setup-claude';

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

/** Known organization types; any other is named from its words. A Map: `constructor` is no type. */
const KNOWN_TYPES = new Map<string, string>([
  ['claude_pro', 'Pro'],
  ['claude_max', 'Max'],
  ['claude_team', 'Team'],
  ['claude_enterprise', 'Enterprise'],
]);

/** An environment flag that is set, as Claude Code reads one: `1`, `true`, `yes` or `on`. */
function isTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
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
  const base = KNOWN_TYPES.get(lower) ?? nameFromType(lower);
  if (base === '') return undefined;
  const multiplier = tierMultiplier(account.organizationRateLimitTier) ?? tierMultiplier(account.userRateLimitTier);
  return { kind: 'subscription', name: multiplier ? `${base} ${multiplier}` : base, extraUsage, source: 'config' };
}

/** The rules over lazily read files: `settings()` and `claudeJson()` run only when needed. */
function decidePlan(env: EnvVars, statusLine: unknown, settings: () => unknown, claudeJson: () => unknown): ClaudePlan {
  for (const [variable, name] of CLOUD_PROVIDERS) {
    if (isTruthy(env[variable])) return { kind: 'cloud', name, extraUsage: false, source: 'env' };
  }
  const hasLimits = isObject(statusLine) && isObject(statusLine.rate_limits);
  if (!hasLimits) {
    if (nonEmptyString(env.ANTHROPIC_API_KEY) || nonEmptyString(env.ANTHROPIC_AUTH_TOKEN)) {
      return { kind: 'api', name: 'API', extraUsage: false, source: 'env' };
    }
    const userSettings = settings();
    if (isObject(userSettings) && nonEmptyString(userSettings.apiKeyHelper)) {
      return { kind: 'api', name: 'API', extraUsage: false, source: 'config' };
    }
  }
  const config = claudeJson();
  // An Anthropic Console login keeps its key here; a leftover `oauthAccount` must not name a plan.
  if (!hasLimits && isObject(config) && nonEmptyString(config.primaryApiKey)) {
    return { kind: 'api', name: 'API', extraUsage: false, source: 'config' };
  }
  const account = planFromAccount(config);
  if (account) return account;
  return hasLimits
    ? { kind: 'subscription', name: 'Subscription', extraUsage: false, source: 'guess' }
    : { kind: 'api', name: 'API', extraUsage: false, source: 'guess' };
}

/** Works out the plan from its inputs (pure). */
export function planFrom({ env, claudeJson, settings, statusLine }: PlanInputs): ClaudePlan {
  return decidePlan(env, statusLine, () => settings, () => claudeJson);
}

/**
 * A JSON file's content, or undefined when it is missing, unreadable or not JSON. Content that
 * does not parse is read once more: Claude Code rewrites `.claude.json` often, and a read may land
 * in the middle of a write.
 */
function readJson(path: string): unknown {
  for (let attempt = 0; ; attempt++) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
    try {
      return JSON.parse(text);
    } catch {
      if (attempt >= 1) return undefined;
    }
  }
}

/**
 * The plan of the Claude Code whose environment is `env`. The config folder is
 * `CLAUDE_CONFIG_DIR` (resolved against `cwd`, default the process's folder) or `<home>/.claude`
 * (`claudeConfigDir`); `.claude.json` is in `CLAUDE_CONFIG_DIR` when it is set, else in the home
 * folder (`claudeHome`: `USERPROFILE` on Windows, `HOME` elsewhere); `settings.json` is in the
 * config folder. Missing, unreadable or non-JSON files count as absent. Never throws.
 */
export function readClaudePlan(env: EnvVars, statusLine: unknown, cwd?: string, platform: NodeJS.Platform = process.platform): ClaudePlan {
  try {
    const configDir = (): string => claudeConfigDir(env, cwd, platform);
    const claudeJsonPath = (): string => (env.CLAUDE_CONFIG_DIR ? configDir() : claudeHome(env, platform));
    return decidePlan(
      env,
      statusLine,
      () => readJson(join(configDir(), 'settings.json')),
      () => readJson(join(claudeJsonPath(), '.claude.json')),
    );
  } catch {
    return planFrom({ env, statusLine });
  }
}
