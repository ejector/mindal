// What agents are taught for showing changes, run as it is written: the command of the skill, of
// `mindal view diff --help` and of the README, through the bundled CLI and run-core, in bash and (when
// installed) in zsh, over a scratch repository whose git settings would each change the diff: new,
// renamed, deleted and binary files on a branch behind `main`, from a subfolder with new files, during
// an unfinished merge, for a merge commit, and narrowed by paths.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { diffFiles } from '../../src/diff-view/diff-files';
import { plainDiff } from '../../src/diff-view/diff-text';
import { CLI, runProcess, startRunCore, type ProcessResult, type RunCore } from '../run-core-process';

const repoRoot = join(import.meta.dirname, '../..');
const text = (path: string): string => readFileSync(join(repoRoot, path), 'utf8').replace(/\r\n/g, '\n');

/** The one shell command in a text that ends in `mindal view diff`, without the text's indent. */
function commandIn(document: string): string {
  const found = [...document.matchAll(/^( *)\(\n[\s\S]*?\n\1\) \| mindal view diff .*$/gm)];
  expect(found).toHaveLength(1);
  return found[0]![0].replaceAll(`\n${found[0]![1]!}`, '\n').trimStart();
}

const COMMAND = commandIn(text('src/cli/skill.md'));
const BASE = '--merge-base main';
const NEW_FILES = /git ls-files[\s\S]*done\n/;

it('is the same command in the skill, in the help and in the README', async () => {
  const help = await runProcess(process.execPath, [CLI, 'view', 'diff', '--help'], {});
  expect(commandIn(help.stdout).replace('"My change"', '"What changed"')).toBe(COMMAND);
  expect(commandIn(text('README.md'))).toBe(COMMAND);
  expect(COMMAND.split(BASE)).toHaveLength(2);
  expect(COMMAND).toMatch(NEW_FILES);
});

describe.runIf(process.platform !== 'win32').each(['/bin/bash', '/bin/zsh'].filter((shell) => existsSync(shell)))('the command in %s', (shell) => {
  // Short root: the socket path must stay below the unix limit. realpath: macOS's /private/var.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mindal-sd-')));
  const repo = join(root, 'repo');
  const tools = join(root, 'tools');
  const received = join(root, 'received.diff');
  let core: RunCore;
  let session: string;
  let env: Record<string, string>;

  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (path: string, content: string): void => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const lines = (count: number, changed = 0, to = ''): string => Array.from({ length: count }, (_, i) => (i + 1 === changed ? `${to}\n` : `line ${i + 1}\n`)).join('');
  const commit = (message: string): void => {
    git('add', '.');
    git('commit', '-qm', message);
  };

  /** Runs a command as an agent does; its diff goes through `tee`, so that the test sees it too. */
  async function show(command: string, folder = repo): Promise<{ result: ProcessResult; files: string[] }> {
    rmSync(received, { force: true });
    const clean = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc'];
    const result = await runProcess(shell, [...clean, '-c', command], env, folder);
    const files = diffFiles(plainDiff(readFileSync(received, 'utf8'))).map(({ kind, path, added, removed, binary }) => `${kind} ${path}${binary ? ' binary' : ` +${added} -${removed}`}`);
    return { result, files: files.sort() };
  }

  beforeAll(async () => {
    core = await startRunCore(root);
    mkdirSync(tools);
    writeFileSync(join(tools, 'mindal'), `#!/bin/sh\ntee '${received}' | '${core.shim}' "$@"\n`);
    chmodSync(join(tools, 'mindal'), 0o755);
    session = JSON.parse((await core.cli(['session', 'list', '--json'])).stdout)[0].id;
    env = { ...core.env, PATH: `${tools}:${core.env.PATH}`, MINDAL_SESSION_ID: session, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'gitconfig') };
    writeFileSync(
      join(root, 'gitconfig'),
      '[user]\nname = Test\nemail = test@example.com\n[init]\ndefaultBranch = main\n[color]\nui = always\n[diff]\nnoprefix = true\nmnemonicPrefix = true\nexternal = false\nsubmodule = log\n',
    );
  });

  afterAll(async () => {
    await core.stop();
    rmSync(root, { recursive: true, force: true });
  });

  // A branch `feature` behind `main`: both changed shared.ts, main has a file of its own.
  beforeEach(() => {
    rmSync(repo, { recursive: true, force: true });
    mkdirSync(repo);
    git('init', '-q');
    write('.gitignore', '*.log\n');
    write('src/main.ts', lines(40));
    write('src/shared.ts', lines(9));
    write('lib/was.ts', lines(30));
    write('gone.txt', 'gone\n');
    write('logo.png', 'a\0b');
    commit('base');
    git('checkout', '-qb', 'feature');
    write('src/main.ts', lines(40, 20, 'mine'));
    git('mv', 'lib/was.ts', 'lib/now.ts');
    commit('committed work');
    git('checkout', '-q', 'main');
    write('others.ts', 'others\n');
    write('src/shared.ts', lines(9, 5, 'theirs'));
    commit('work of others');
    git('checkout', '-q', 'feature');
  });

  const COMMITTED = ['changed src/main.ts +1 -1', 'renamed lib/now.ts +0 -0'];
  /** What is not committed: changes, and new files with names that need care. */
  function uncommitted(): string[] {
    git('rm', '-q', 'gone.txt');
    write('logo.png', 'a\0c');
    write('src/new part/first file.ts', 'one\n');
    write('src/new part/größe.ts', 'one\ntwo\n');
    write('src/new part/build.log', 'ignored\n');
    write('src/new.bin', 'x\0y');
    write('-dash.txt', 'dash\n');
    return ['changed logo.png binary', 'deleted gone.txt +0 -1', 'new -dash.txt +1 -0', 'new src/new part/first file.ts +1 -0', 'new src/new part/größe.ts +2 -0', 'new src/new.bin binary'];
  }

  it('shows the branch’s own work with its new files, from any folder, and leaves the index alone', async () => {
    const all = [...COMMITTED, ...uncommitted()].sort();
    const status = git('status', '--porcelain');
    for (const folder of [repo, join(repo, 'src/new part')]) {
      const shown = await show(COMMAND, folder);
      expect(shown).toEqual({ result: { code: 0, stdout: 'diff What changed\n', stderr: '' }, files: all });
    }
    expect(git('status', '--porcelain')).toBe(status);
    const [listed] = JSON.parse((await core.cli(['session', 'list', '--json'])).stdout);
    expect(listed.viewer).toMatchObject({ kind: 'diff', target: 'What changed' });
  });

  it('shows the uncommitted changes alone, and a part by paths', async () => {
    const changes = uncommitted();
    expect((await show(COMMAND.replace(BASE, 'HEAD'))).files).toEqual(changes.sort());
    const narrowed = (paths: string): string => COMMAND.replace(BASE, `${BASE} ${paths}`).replace('--exclude-standard', `--exclude-standard ${paths}`);
    const inSrc = [...COMMITTED, ...changes].filter((file) => file.includes(' src/')).sort();
    expect((await show(narrowed('-- src docs'), join(repo, 'lib'))).files).toEqual(inSrc);
    expect((await show(narrowed("-- . ':!src'"), join(repo, 'src'))).files).toEqual([...COMMITTED, ...changes].filter((file) => !file.includes(' src/')).sort());
  });

  it('shows an unfinished merge with its conflicts, and a merge commit against one parent', async () => {
    write('src/shared.ts', lines(9, 5, 'ours'));
    commit('the same line');
    expect(() => git('merge', 'main')).toThrow();
    write('src/new.ts', 'new\n');
    // Without a base git itself writes a combined diff, which is refused.
    const combined = await runProcess(shell, ['-c', 'git diff --no-color --no-ext-diff | mindal view diff "$MINDAL_SESSION_ID"'], env, repo);
    expect(combined).toMatchObject({ code: 2, stderr: expect.stringContaining('combined diff') });
    expect((await show(COMMAND.replace(BASE, 'HEAD'), join(repo, 'src'))).files).toEqual(['changed src/shared.ts +4 -0', 'new others.ts +1 -0', 'new src/new.ts +1 -0']);

    write('src/shared.ts', lines(9, 5, 'both'));
    git('add', 'src/shared.ts');
    git('commit', '-qm', 'merge');
    const merge = git('rev-parse', 'HEAD').trim();
    const oneParent = COMMAND.replace(BASE, `${merge}^1 ${merge}`).replace(/ &&\n\s*git ls-files[\s\S]*done\n/, '\n');
    expect(oneParent).not.toContain('ls-files');
    expect((await show(oneParent)).files).toEqual(['changed src/shared.ts +1 -1', 'new others.ts +1 -0']);
  });

  it('opens nothing when git fails, also with new files at hand', async () => {
    uncommitted();
    await core.cli(['view', 'close', session]);
    const { result, files } = await show(COMMAND.replace(BASE, '--merge-base nowhere'));
    expect(result).toMatchObject({ code: 2, stdout: '' });
    expect(result.stderr).toContain('nowhere');
    expect(result.stderr).toContain('the diff is empty');
    expect(files).toEqual([]);
    expect(JSON.parse((await core.cli(['session', 'list', '--json'])).stdout)[0].viewer).toBeNull();
  });
});
