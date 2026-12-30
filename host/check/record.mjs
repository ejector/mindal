// Records what programs print into a PTY, for `tests/integration/host-screen.test.ts`:
// `node host/check/record.mjs [name…]` writes `host/check/recordings/<name>.json`, {cols, rows,
// events: [output | [cols, rows]]} with a resize as a pair. The repository is public: a recording
// holds only what is made up here, no folder, user or machine name; look at it before a commit.
// The programs run in `out/host/mindal-host` (`npm run build` makes it).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const [COLS, ROWS] = [100, 30];
const folder = join(import.meta.dirname, 'recordings');
const temp = mkdtempSync(join(tmpdir(), 'mindal-record-'));
const work = join(temp, 'work');
const env = {
  PATH: '/usr/bin:/bin', HOME: temp, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'en_US.UTF-8', LESSHISTFILE: '-',
  BASH_SILENCE_DEPRECATION_WARNING: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
};

const code = Array.from({ length: 40 }, (_, i) => `/** Adds ${i} to a number; the comment is long enough to be wrapped when the window gets narrow. */
export function add${i}(value: number): number {
\treturn value + ${i}; // "жц" and 語
}
`).join('\n');
const unicode = `emoji: 😀 🚀 🐈 end\nflags: 🇺🇦 🇯🇵🇫🇷 🏳️‍🌈 keycaps: 1️⃣ #️⃣ skin: 👍🏽 ☝🏿 family: 👨‍👩‍👧‍👦 👩🏽‍💻 heart: ❤️ end\ncjk: 日本語 한국어 中文 end\ncombining: e\u0301 n\u0303 и\u0306 end
box: ┌──┬──┐ │░▒▓█│ ● ◐ ✳ ⎿ ❯ end\narabic, hebrew: سلام שלום end\n${'日本語'.repeat(40)}\n${'😀'.repeat(70)}\n${'🇺🇦1️⃣👨‍👩‍👧.'.repeat(30)}\n`;
const styles = String.raw`for i in 0 1 2 3 4 5 7 8 9 21 53; do printf "\033[${'$'}{i}mstyle ${'$'}i\033[0m "; done; echo
for i in $(seq 0 15) 16 88 200 231 232 255; do printf "\033[38;5;${'$'}{i}mfg\033[48;5;${'$'}{i}mbg\033[0m "; done; echo
printf "\033[1;31mbold red \033[91mbright\033[0m \033[38;2;10;200;90mtrue\033[48;2;60;0;90mcolor\033[0m\n"
printf "\033[4:3mcurly\033[0m \033[4:3;58;2;255;0;0mred curly\033[0m \033[4:2mdouble\033[0m \033[4:5mdashed\033[0m\n"
printf "\033]8;;https://example.com\033\\link\033]8;;\033\\ after\n\033[44m blue to the edge \033[K\033[0m\n\ttab\tstops\n"
printf "\033(0lqqk\033(B box\n"; printf 'long %.0s' $(seq 1 90); echo; echo done`;

const shell = (script) => ['/bin/bash', ['--noprofile', '--norc', '-c', script]];
const RECORDINGS = {
  styles: { run: shell(styles) },
  unicode: { run: shell('cat unicode.txt') },
  resize: {
    run: shell('cat unicode.txt; for i in $(seq 1 40); do printf "word%d " $(seq 1 40); echo; done; read x; echo "after: $x"; read x; echo bye'),
    keys: [[70, 20], 'one\r', [130, 40], 'two\r'],
  },
  prompt: {
    run: ['/bin/bash', ['--noprofile', '--norc', '-i']],
    env: { PS1: String.raw`\[\e]133;A\a\e]7;file://host/work\a\]work $ \[\e]133;B\a\]`, PROMPT_COMMAND: String.raw`printf '\033]133;D;%s\007' $?` },
    keys: ['seq 1 40\r', `echo ${'x'.repeat(180)}`, '\x01', '\x05\r', 'false\r', 'clear\r', 'cat unicode.txt\r', 'echo half a li'],
  },
  // The window changes while a command longer than a row is being typed.
  typing: {
    run: ['/bin/bash', ['--noprofile', '--norc', '-i']],
    env: { PS1: 'work $ ' },
    keys: ['seq 1 5\r', `echo ${'word '.repeat(28)}`, [160, 30], 'more', [70, 24], ' and more\r', 'echo next\r'],
  },
  git: { run: ['git', ['--no-pager', 'log', '--graph', '--color=always', '--stat']] },
  less: { run: ['less', ['-R', 'sample.ts']], before: 'before less\r\n', keys: [' ', ' ', '/add2\r', 'n', 'q'] },
  vim: {
    run: ['vim', ['-u', 'NONE', '-i', 'NONE', '-n', '-N', '-c', 'syntax on | set number hlsearch ruler background=dark', 'sample.ts']],
    before: 'before vim\r\n',
    keys: ['20j', '/value\r', ':split\r', 'Ghello\x1b', [80, 24], ':vsplit\r', ':qa!\r'],
  },
};

/** An agent's screen as such programs draw it: below the text, redrawn in place. */
function agent() {
  const box = (text) => `\x1b[38;2;136;136;136m╭${'─'.repeat(COLS - 2)}╮\x1b[39m\r\n│ \x1b[1m❯\x1b[22m ${text.padEnd(COLS - 5)}│\r\n╰${'─'.repeat(COLS - 2)}╯\r\n  \x1b[2m? for shortcuts\x1b[22m`;
  const draw = (text) => `\x1b[?2026h${text}\x1b[?2026l`;
  const steps = ['\x1b[?25l\x1b[?2004h\x1b[?1004h\x1b[>1u\x1b[>4;2m\x1b[?2031h\x1b[c\x1b[>0q\x1b[?u\x1b]11;?\x07\x1b]0;✳ Agent\x07', draw(`\x1b[38;5;174m✻\x1b[39m \x1b[1mWelcome\x1b[22m\r\n\r\n${box('')}`)];
  for (let i = 0; i < 24; i++) {
    const dot = '·✢✳✶✻✽'[i % 6];
    const text = [
      `⏺ \x1b[1mRead\x1b[22m(sample-${i}.ts)\r\n  ⎿  Read \x1b[1m${i * 7}\x1b[22m lines 🚀\r\n`,
      `\x1b[48;2;34;92;43m ${i} \x1b[38;2;77;200;81m+\x1b[39m  return ${i}; // 日本語\x1b[K\x1b[49m\r\n\x1b[48;2;122;41;54m ${i} -  return;\x1b[K\x1b[49m\r\n`,
      `${'A sentence of the answer that is longer than the window is wide and wraps by itself. '.repeat(2)}\r\n`,
    ][i % 3];
    steps.push(`\x1b]0;${dot} Working\x07`, draw(`\r\x1b[4A\x1b[J${text}\x1b[38;5;174m${dot} Thinking…\x1b[39m \x1b[2m(${i}s · esc to interrupt)\x1b[22m\r\n${box(`question ${i}`)}`));
  }
  const middle = steps.length - 8;
  return [steps.slice(0, middle).join(''), [80, 24], steps.slice(middle).join(''), '\r\n\x1b[?25h\x1b[?2004l\x1b[?1004l\x1b[<u\x1b]0;\x07'];
}

/** The client for tests, `tests/host-process.ts`. */
async function loadClient() {
  process.chdir(join(import.meta.dirname, '..', '..'));
  const outfile = join(temp, 'client.mjs');
  await build({ entryPoints: ['tests/host-process.ts'], outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'warning' });
  return import(pathToFileURL(outfile));
}

async function record({ FROM, HostClient, startHost, TO }, { run: [program, args], keys = [], before = '', env: extra }) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const request = { program, args, cols: COLS, rows: ROWS, cwd: work, env: { ...env, ...extra } };
  const { client } = await HostClient.connect(await startHost(temp, 's_record', request));
  const over = () => client.frames.some(({ type }) => type === FROM.EXIT);
  // The output up to each resize ends where the host's answer comes.
  const events = [before.repeat(40)];
  let from = 0;
  const take = () => {
    events.push(client.output(from));
    from = client.frames.length;
  };
  for (const key of keys) {
    await wait(600);
    if (over()) break;
    if (Array.isArray(key)) {
      await client.ask(TO.SYNC);
      take();
      events.push(key);
      client.send(TO.RESIZE, { cols: key[0], rows: key[1] });
    } else client.input(key);
  }
  if (keys.length > 0) await wait(1500);
  else await client.next(FROM.EXIT);
  take();
  client.send(TO.END);
  await client.whenClosed();
  return events;
}

/** Joins the output between two resizes. */
function joined(events) {
  const parts = [];
  for (const event of events) {
    if (Array.isArray(event)) parts.push(event);
    else if (typeof parts.at(-1) === 'string') parts.push(parts.pop() + event);
    else parts.push(event);
  }
  return parts;
}

function git(...args) {
  const person = { NAME: 'Example', EMAIL: 'example@example.com', DATE: '2026-01-01T12:00:00Z' };
  const identity = Object.entries(person).flatMap(([key, value]) => [[`GIT_AUTHOR_${key}`, value], [`GIT_COMMITTER_${key}`, value]]);
  execFileSync('git', args, { cwd: work, env: { ...env, ...Object.fromEntries(identity) }, stdio: 'ignore' });
}

try {
  mkdirSync(folder, { recursive: true });
  mkdirSync(work);
  writeFileSync(join(work, 'sample.ts'), code);
  writeFileSync(join(work, 'unicode.txt'), unicode);
  git('init', '--initial-branch', 'main');
  for (let i = 0; i < 12; i++) {
    writeFileSync(join(work, `part-${i % 5}.txt`), 'text\n'.repeat(i * 3 + 1));
    git('add', '.');
    git('commit', '--message', `Change number ${i}`);
  }
  const names = process.argv.length > 2 ? process.argv.slice(2) : [...Object.keys(RECORDINGS), 'agent'];
  const client = await loadClient();
  for (const name of names) {
    const events = name === 'agent' ? agent() : joined(await record(client, RECORDINGS[name]));
    writeFileSync(join(folder, `${name}.json`), `${JSON.stringify({ cols: COLS, rows: ROWS, events }, null, 1)}\n`);
    console.log(name, events.filter((event) => typeof event === 'string').join('').length, 'characters');
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
