// Argument parsing of the headless core runner.
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRunCoreArgs } from '../../src/core/run-core';

describe('parseRunCoreArgs', () => {
  it('takes the data folder and shell from arguments or the environment', () => {
    expect(parseRunCoreArgs(['--data-dir', '/d', '--shell', '/bin/bash --norc'], {})).toEqual({ dataDir: resolve('/d'), shell: '/bin/bash --norc' });
    expect(parseRunCoreArgs([], { MINDAL_DATA_DIR: 'rel', MINDAL_TEST_SHELL: '/bin/sh' })).toEqual({ dataDir: resolve('rel'), shell: '/bin/sh' });
    expect(parseRunCoreArgs(['--data-dir', '/a'], { MINDAL_DATA_DIR: '/b' }).dataDir).toBe(resolve('/a'));
  });

  it('requires a data folder and rejects unknown arguments', () => {
    expect(() => parseRunCoreArgs([], {})).toThrow(/data folder is required/);
    expect(() => parseRunCoreArgs(['--data-dir'], {})).toThrow(/needs a value/);
    expect(() => parseRunCoreArgs(['--data-dir', '/d', '--nope'], {})).toThrow(/Unknown argument/);
  });
});
