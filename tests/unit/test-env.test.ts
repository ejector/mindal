// `sanitizedEnv()`: what a test starts gets nothing of the developer's git, Codex or running Mindal.
import { afterEach, expect, it, vi } from 'vitest';
import { sanitizedEnv } from '../test-env';

afterEach(() => vi.unstubAllEnvs());

it('drops inherited variables that lead to the real setup, and keeps the others', () => {
  const dropped = ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_CONFIG_GLOBAL', 'XDG_CONFIG_HOME', 'CODEX_HOME', 'MINDAL_SOCKET'];
  for (const name of [...dropped, 'KEPT_GIT_DIR']) vi.stubEnv(name, '/real');
  const env = sanitizedEnv();
  expect(dropped.filter((name) => name in env)).toEqual([]);
  expect(env.KEPT_GIT_DIR).toBe('/real');
});
