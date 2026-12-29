// Records what programs print into a PTY: `node record.mjs <out folder> [name…]`.
// A recording is JSON: {cols, rows, events: [{out: base64} | {resize: [cols, rows]}]}.
// `claude` runs the real Claude Code with one short paid turn: only when named.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pty from 'node-pty';

const repo = resolve(import.meta.dirname, '../..');
const work = mkdtempSync(join(tmpdir(), 'mindal-rec-'));
const home = mkdtempSync(join(tmpdir(), 'mindal-home-'));
const source = join(repo, 'src/core/model.ts');
writeFileSync(join(work, 'unicode.txt'), [
  'emoji: 😀 🚀 👍🏽 👨‍👩‍👧 🇷🇺 ❤️ ✔️ ⚠️ 1️⃣ end', 'cjk: 日本語 한국어 中文 end', 'combining: é ñ ä̃ й ё end',
  'cyrillic: Привет, мир', 'box: ┌──┬──┐ │░▒▓█│ ● ◐ ✳ ⏺ ⎿ ❯ end', 'zero width: a\u200bb c\u200dd end', 'arabic/hebrew: سلام שלום end', '',
].join('\n').repeat(3) + '日本語'.repeat(40) + '\n' + '😀'.repeat(70) + '\n');
const sgr = String.raw`for i in 0 1 2 3 4 5 7 8 9 21 53; do printf "\033[${'$'}{i}mstyle ${'$'}i\033[0m "; done; echo
for i in $(seq 0 15) 16 88 200 231 232 255; do printf "\033[38;5;${'$'}{i}mfg\033[48;5;${'$'}{i}mbg\033[0m "; done; echo
printf "\033[1;31mbold red \033[91mbright\033[0m \033[38;2;10;200;90mtrue\033[48;2;60;0;90mcolor\033[0m\n"
printf "\033[4:3mcurly\033[0m \033[4:3;58;2;255;0;0mred curly\033[0m \033[4:2mdouble\033[0m \033[4:5mdashed\033[0m\n"
printf "\033]8;;https://example.com\033\\link\033]8;;\033\\ after\n\033[44m blue to the edge \033[K\033[0m\n\ttab\tstops\n"
printf "\033(0lqqk\033(B box\n"; printf 'long %.0s' $(seq 1 90); echo; echo done`;
const type = (text, wait = 250) => ({ text, wait });
const shell = (script) => ['/bin/bash', ['--noprofile', '--norc', '-c', script]];

const RECORDINGS = {
  styles: { run: shell(sgr) },
  unicode: { run: shell('cat unicode.txt') },
  git: { run: ['git', ['-C', repo, '--no-pager', 'log', '--graph', '--color=always', '--stat', '-n', '60']] },
  history: { run: shell('for i in $(seq 1 13000); do echo "line $i of a long build log"; done') },
  resize: { run: shell('cat unicode.txt; for i in $(seq 1 60); do printf "word%d " $(seq 1 60); echo; done; read x; echo "after: $x"; read x; echo bye'),
    keys: [{ resize: [70, 24] }, type('one\r'), { resize: [150, 45] }, type('two\r')] },
  prompt: { run: ['/bin/bash', ['--noprofile', '--norc', '-i']],
    keys: [type('ls -la /usr/bin | head -40\r'), type('echo ' + 'x'.repeat(200)), type('\x01'), type('\x05\r'), type('clear\r'), type('seq 1 30\r'), type('echo half a li')] },
  less: { run: ['/usr/bin/less', ['-R', source]], keys: [type(' '), type(' '), type('/export\r'), type('n'), type('q')], before: 'history before less' },
  vim: { run: ['/usr/bin/vim', ['-u', 'NONE', '-N', '-c', 'syntax on | set number hlsearch ruler background=dark', source]], before: 'history before vim',
    keys: [type('30j'), type('/class\r'), type(':split\r'), type('Ghello\x1b', 400), { resize: [90, 30] }, type(':vsplit\r'), type(':qa!\r')] },
  top: { run: ['/usr/bin/top', ['-s', '1', '-n', '25']], keys: [type('', 3500), type('q')] },
  vitest: { run: [process.execPath, [join(repo, 'node_modules/vitest/vitest.mjs'), 'run', '--project', 'unit', 'tests/unit/ids.test.ts', 'tests/unit/keys.test.ts']], cwd: repo },
  claude: { run: ['claude', ['--model', 'haiku', '--setting-sources', '', '--strict-mcp-config', '--allowedTools', 'Bash(ls:*)']], real: true, cwd: repo, // a folder Claude Code already trusts
    keys: [type('', 5000), type('Run ls -la here, then print a markdown table with 3 rows about cats and a 12 line python code block. No other tools.', 700), type('\r', 28000), { resize: [100, 35] }, type('/help', 1000), type('\r', 1500), type('\x1b', 800), type('\x03', 300), type('\x03', 1500)] },
};

function env(real) {
  const kept = real ? Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(MINDAL_|CLAUDE|ELECTRON_)/.test(k))) : { PATH: process.env.PATH, HOME: home };
  return { ...kept, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'en_US.UTF-8', ...(real ? { HOME: homedir() } : { PS1: '$ ' }) };
}

function record(name, { run: [file, args], keys = [], before, cwd = work, real }) {
  return new Promise((done) => {
    const [cols, rows] = [120, 40];
    const events = before ? [{ out: Buffer.from(`${before}\r\n`.repeat(60)).toString('base64') }] : [];
    const child = pty.spawn(file, args, { cols, rows, cwd, env: env(real), encoding: null });
    let over = false;
    child.onData((data) => events.push({ out: Buffer.from(data).toString('base64') }));
    child.onExit(() => setTimeout(() => {
      over = true;
      writeFileSync(join(process.argv[2], `${name}.json`), JSON.stringify({ cols, rows, events }));
      console.log(name, events.length, 'events', events.reduce((n, e) => n + (e.out ? Buffer.from(e.out, 'base64').length : 0), 0), 'bytes');
      done();
    }, 100));
    // The recording has no terminal: answer the cursor position query some programs wait for.
    child.onData((data) => { if (!over && String(data).includes('\x1b[6n')) child.write('\x1b[1;1R'); });
    (async () => {
      await new Promise((r) => setTimeout(r, 700));
      for (const key of keys) {
        if (over) return;
        if (key.resize) { events.push({ resize: key.resize }); child.resize(...key.resize); } else if (key.text) child.write(key.text);
        await new Promise((r) => setTimeout(r, key.wait ?? 400));
      }
      if (keys.length) setTimeout(() => { if (!over) child.kill(); }, 1500);
    })();
  });
}

mkdirSync(process.argv[2], { recursive: true });
const names = process.argv.length > 3 ? process.argv.slice(3) : Object.keys(RECORDINGS).filter((n) => !RECORDINGS[n].real);
await Promise.all(names.map((name) => record(name, RECORDINGS[name])));
