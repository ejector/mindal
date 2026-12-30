// Plan detection for the session bar: the rules of `planFrom` and the files `readClaudePlan`
// reads. Only temp folders: never the real ~/.claude or ~/.claude.json.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { planFrom, readClaudePlan } from '../../src/core/claude-plan';

const root = mkdtempSync(join(tmpdir(), 'mindal-plan-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const LIMITS = { rate_limits: { five_hour: { used_percentage: 42, resets_at: 1_900_000_000 } } };

function account(fields: Record<string, unknown>): unknown {
  return { oauthAccount: { emailAddress: 'someone@example.com', ...fields } };
}

describe('planFrom', () => {
  it('names the known organization types', () => {
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'claude_pro' }) })).toEqual({
      kind: 'subscription',
      name: 'Pro',
      extraUsage: false,
      source: 'config',
    });
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'claude_max' }) }).name).toBe('Max');
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'claude_team' }) }).name).toBe('Team');
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'claude_enterprise' }) }).name).toBe('Enterprise');
  });

  it('adds the tier multiplier from the organization or the user tier', () => {
    const max5 = account({ organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_5x' });
    expect(planFrom({ env: {}, claudeJson: max5 }).name).toBe('Max 5x');
    const max20 = account({ organizationType: 'claude_max', userRateLimitTier: 'default_claude_max_20x' });
    expect(planFrom({ env: {}, claudeJson: max20 }).name).toBe('Max 20x');
    const both = account({
      organizationType: 'claude_max',
      organizationRateLimitTier: 'default_claude_max_20x',
      userRateLimitTier: 'default_claude_max_5x',
    });
    expect(planFrom({ env: {}, claudeJson: both }).name).toBe('Max 20x');
    const plain = account({ organizationType: 'claude_pro', organizationRateLimitTier: 'default_claude_ai' });
    expect(planFrom({ env: {}, claudeJson: plain }).name).toBe('Pro');
  });

  it('reads extra usage', () => {
    const on = account({ organizationType: 'claude_max', hasExtraUsageEnabled: true });
    expect(planFrom({ env: {}, claudeJson: on }).extraUsage).toBe(true);
    const off = account({ organizationType: 'claude_max', hasExtraUsageEnabled: false });
    expect(planFrom({ env: {}, claudeJson: off }).extraUsage).toBe(false);
    const odd = account({ organizationType: 'claude_max', hasExtraUsageEnabled: 'yes' });
    expect(planFrom({ env: {}, claudeJson: odd }).extraUsage).toBe(false);
  });

  it('gives the free plan its own kind', () => {
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'claude_free' }) })).toMatchObject({ kind: 'free', name: 'Free' });
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'free' }) })).toMatchObject({ kind: 'free', name: 'Free' });
  });

  it('names an unknown type from its words', () => {
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'claude_xyz' }) })).toMatchObject({
      kind: 'subscription',
      name: 'Xyz',
      source: 'config',
    });
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'claude_super_plan' }) }).name).toBe('Super Plan');
    // Names of Object.prototype members are types like any other.
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'constructor' }) }).name).toBe('Constructor');
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: 'toString' }) }).name).toBe('Tostring');
    expect(planFrom({ env: {}, claudeJson: account({ organizationType: '__proto__' }) }).name).toBe('Proto');
    const tiered = account({ organizationType: 'studio', organizationRateLimitTier: 'tier_studio_10x' });
    expect(planFrom({ env: {}, claudeJson: tiered }).name).toBe('Studio 10x');
  });

  it('guesses from the status line when the config is missing or in another format', () => {
    for (const claudeJson of [undefined, null, 42, [], {}, { oauthAccount: 'x' }, account({}), account({ organizationType: 7 }), account({ organizationType: '  ' }), account({ organizationType: 'claude_' })]) {
      expect(planFrom({ env: {}, claudeJson, statusLine: LIMITS })).toEqual({
        kind: 'subscription',
        name: 'Subscription',
        extraUsage: false,
        source: 'guess',
      });
      expect(planFrom({ env: {}, claudeJson, statusLine: { model: {} } })).toEqual({ kind: 'api', name: 'API', extraUsage: false, source: 'guess' });
    }
    expect(planFrom({ env: {}, statusLine: { rate_limits: null } }).kind).toBe('api');
    expect(planFrom({ env: {}, statusLine: 'garbage' }).kind).toBe('api');
  });

  it('takes an API key without rate limits as API', () => {
    const max = account({ organizationType: 'claude_max' });
    expect(planFrom({ env: { ANTHROPIC_API_KEY: 'sk-test' }, claudeJson: max, statusLine: {} })).toEqual({
      kind: 'api',
      name: 'API',
      extraUsage: false,
      source: 'env',
    });
    expect(planFrom({ env: { ANTHROPIC_API_KEY: '' }, claudeJson: max, statusLine: {} }).name).toBe('Max');
  });

  it('takes a gateway token (ANTHROPIC_AUTH_TOKEN) without rate limits as API', () => {
    const max = account({ organizationType: 'claude_max' });
    expect(planFrom({ env: { ANTHROPIC_AUTH_TOKEN: 'token' }, claudeJson: max, statusLine: {} })).toEqual({
      kind: 'api',
      name: 'API',
      extraUsage: false,
      source: 'env',
    });
    expect(planFrom({ env: { ANTHROPIC_AUTH_TOKEN: ' ' }, claudeJson: max, statusLine: {} }).name).toBe('Max');
    expect(planFrom({ env: { ANTHROPIC_AUTH_TOKEN: 'token' }, claudeJson: max, statusLine: LIMITS }).name).toBe('Max');
  });

  it('takes the login when an API key is set but the status line has rate limits', () => {
    const max = account({ organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_5x' });
    expect(planFrom({ env: { ANTHROPIC_API_KEY: 'sk-test' }, claudeJson: max, statusLine: LIMITS }).name).toBe('Max 5x');
    expect(planFrom({ env: { ANTHROPIC_API_KEY: 'sk-test' }, statusLine: LIMITS })).toMatchObject({ kind: 'subscription', source: 'guess' });
  });

  it('takes apiKeyHelper as API', () => {
    const max = account({ organizationType: 'claude_max' });
    expect(planFrom({ env: {}, claudeJson: max, settings: { apiKeyHelper: '~/bin/key.sh' } })).toEqual({
      kind: 'api',
      name: 'API',
      extraUsage: false,
      source: 'config',
    });
    expect(planFrom({ env: {}, claudeJson: max, settings: { apiKeyHelper: '~/bin/key.sh' }, statusLine: LIMITS }).name).toBe('Max');
    expect(planFrom({ env: {}, claudeJson: max, settings: { apiKeyHelper: '' } }).name).toBe('Max');
    expect(planFrom({ env: {}, claudeJson: max, settings: { apiKeyHelper: 3 } }).name).toBe('Max');
  });

  it("takes .claude.json's primaryApiKey (an Anthropic Console login) as API, before the account", () => {
    const leftover = { primaryApiKey: 'sk-ant-test', oauthAccount: { organizationType: 'claude_max' } };
    expect(planFrom({ env: {}, claudeJson: leftover })).toEqual({ kind: 'api', name: 'API', extraUsage: false, source: 'config' });
    expect(planFrom({ env: {}, claudeJson: { primaryApiKey: 'sk-ant-test' }, statusLine: {} })).toMatchObject({ kind: 'api', source: 'config' });
    expect(planFrom({ env: {}, claudeJson: leftover, statusLine: LIMITS }).name).toBe('Max');
    expect(planFrom({ env: {}, claudeJson: { ...leftover, primaryApiKey: ' ' } }).name).toBe('Max');
    expect(planFrom({ env: {}, claudeJson: { ...leftover, primaryApiKey: 3 } }).name).toBe('Max');
  });

  it('names the cloud providers, before any other rule', () => {
    const max = account({ organizationType: 'claude_max' });
    for (const [variable, name] of [
      ['CLAUDE_CODE_USE_BEDROCK', 'Bedrock'],
      ['CLAUDE_CODE_USE_VERTEX', 'Vertex'],
      ['CLAUDE_CODE_USE_FOUNDRY', 'Foundry'],
    ] as const) {
      expect(planFrom({ env: { [variable]: '1', ANTHROPIC_API_KEY: 'sk' }, claudeJson: max, statusLine: LIMITS })).toEqual({
        kind: 'cloud',
        name,
        extraUsage: false,
        source: 'env',
      });
      for (const on of ['true', 'YES', ' on ']) {
        expect(planFrom({ env: { [variable]: on }, claudeJson: max }).name).toBe(name);
      }
      // Claude Code counts only 1, true, yes and on as set.
      for (const off of ['', '0', 'false', 'no', 'off', '2', 'enabled']) {
        expect(planFrom({ env: { [variable]: off }, claudeJson: max }).name).toBe('Max');
      }
    }
  });
});

let counter = 0;
/** A fresh folder under the temp root. */
function fresh(): string {
  const dir = join(root, `case-${++counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

describe('readClaudePlan', () => {
  it('reads .claude.json and settings.json from CLAUDE_CONFIG_DIR', () => {
    const dir = fresh();
    const home = fresh();
    writeJson(join(dir, '.claude.json'), account({ organizationType: 'claude_max', organizationRateLimitTier: 'default_claude_max_20x', hasExtraUsageEnabled: true }));
    // The home's .claude.json is not the one of this config folder.
    writeJson(join(home, '.claude.json'), account({ organizationType: 'claude_pro' }));
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: dir, HOME: home }, LIMITS)).toEqual({
      kind: 'subscription',
      name: 'Max 20x',
      extraUsage: true,
      source: 'config',
    });
    writeJson(join(dir, 'settings.json'), { apiKeyHelper: 'key.sh' });
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: dir, HOME: home }, {}).kind).toBe('api');
  });

  it('resolves a relative CLAUDE_CONFIG_DIR against the folder given', () => {
    const base = fresh();
    writeJson(join(base, 'conf', '.claude.json'), account({ organizationType: 'claude_team' }));
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: 'conf', HOME: fresh() }, {}, base).name).toBe('Team');
  });

  it('reads ~/.claude.json and ~/.claude/settings.json without CLAUDE_CONFIG_DIR', () => {
    const home = fresh();
    // The home is USERPROFILE on Windows, HOME elsewhere.
    writeJson(join(home, '.claude.json'), account({ organizationType: 'claude_pro' }));
    expect(readClaudePlan({ HOME: home, USERPROFILE: home }, {}).name).toBe('Pro');
    // A .claude.json inside ~/.claude is not the one Claude Code reads then.
    writeJson(join(home, '.claude', '.claude.json'), account({ organizationType: 'claude_max' }));
    expect(readClaudePlan({ HOME: home, USERPROFILE: home }, {}).name).toBe('Pro');
    writeJson(join(home, '.claude', 'settings.json'), { apiKeyHelper: 'key.sh' });
    expect(readClaudePlan({ HOME: home, USERPROFILE: home }, {}).kind).toBe('api');
  });

  it('takes the home as os.homedir() does: USERPROFILE on Windows, HOME elsewhere', () => {
    const profile = fresh();
    const home = fresh();
    writeJson(join(profile, '.claude.json'), account({ organizationType: 'claude_enterprise' }));
    writeJson(join(home, '.claude.json'), account({ organizationType: 'claude_pro' }));
    const env = { HOME: home, USERPROFILE: profile };
    expect(readClaudePlan(env, {}, undefined, 'win32').name).toBe('Enterprise');
    expect(readClaudePlan(env, {}, undefined, 'linux').name).toBe('Pro');
    expect(readClaudePlan(env, {}, undefined, 'darwin').name).toBe('Pro');
  });

  it('guesses when the files are missing, garbled or unreadable', () => {
    const dir = fresh();
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: dir, HOME: fresh() }, LIMITS)).toMatchObject({ name: 'Subscription', source: 'guess' });
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: join(dir, 'missing'), HOME: fresh() }, {})).toMatchObject({ name: 'API', source: 'guess' });

    writeFileSync(join(dir, '.claude.json'), '{"oauthAccount": {"organizationType": "claude_max"');
    writeFileSync(join(dir, 'settings.json'), 'not json');
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: dir, HOME: fresh() }, LIMITS)).toMatchObject({ name: 'Subscription', source: 'guess' });

    // A folder where a file should be cannot be read.
    const folders = fresh();
    mkdirSync(join(folders, '.claude.json'));
    mkdirSync(join(folders, 'settings.json'));
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: folders, HOME: fresh() }, {})).toMatchObject({ name: 'API', source: 'guess' });
  });

  it('gives a name for a changed format', () => {
    const dir = fresh();
    writeJson(join(dir, '.claude.json'), { account: { plan: 'max' }, oauthAccount: { organization: { type: 'claude_max' } } });
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: dir, HOME: fresh() }, LIMITS).name).toBe('Subscription');
  });

  it('takes the env rules before the files', () => {
    const dir = fresh();
    writeJson(join(dir, '.claude.json'), account({ organizationType: 'claude_max' }));
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: dir, ANTHROPIC_API_KEY: 'sk', HOME: fresh() }, {}).name).toBe('API');
    expect(readClaudePlan({ CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_USE_VERTEX: '1', HOME: fresh() }, LIMITS).name).toBe('Vertex');
  });
});
