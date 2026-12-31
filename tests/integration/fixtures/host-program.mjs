// The program that the tests of `mindal-host` run in a `mindal-host`. It says who it is, then does
// what the lines on its stdin say.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const out = (text) => process.stdout.write(text);
let counting;
let answered = null;

const commands = {
  say: (...words) => out(`${words.join(' ')}\n`),
  exit: (code) => process.exit(Number(code)),
  /** Exits after a while. */
  leave: (code, ms) => setTimeout(() => (out('the last line\n'), process.exit(Number(code))), Number(ms)),
  count() {
    let n = 0;
    counting = setInterval(() => out(`tick ${++n}\n`), 20);
  },
  /** Prints that many coloured lines, then creates a file. */
  lines(count, file) {
    let n = 0;
    const next = () => {
      let text = '';
      for (const end = Math.min(n + 200, Number(count)); n < end; n++) text += `\x1b[${31 + (n % 6)}mline ${n} \x1b[1m${'x'.repeat(n % 60)}\x1b[0m\r\n`;
      if (n < Number(count)) process.stdout.write(text, next);
      else process.stdout.write(`${text}all lines\r\n`, () => file && writeFileSync(file, ''));
    };
    next();
  },
  /** Prints that many marks of 1,000 characters, then creates a file. */
  marks(count, file) {
    let left = Number(count);
    const next = () => {
      left -= 100;
      process.stdout.write(`\x1b]133;B;${'x'.repeat(1000)}\x07`.repeat(100), () => (left > 0 ? next() : writeFileSync(file, '')));
    };
    next();
  },
  /** Prints that many short marks, then creates a file. */
  shortMarks(count, file) {
    let left = Number(count);
    const next = () => {
      left -= 2000;
      process.stdout.write('\x1b]133;A\x07\x1b]133;C\x07'.repeat(1000), () => (left > 0 ? next() : writeFileSync(file, '')));
    };
    next();
  },
  osc: (...words) => out(`\x1b]${words.join(' ')}\x07`),
  raw: (...words) => out(JSON.parse(words.join(' '))),
  /** From here on nothing that is typed is shown, and lines may be long. */
  quiet: () => (process.stdin.setRawMode(true), out('echo off\n')),
  /** Starts a process that does nothing and says its pid. */
  child() {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    out(`child=${child.pid}\n`);
  },
  /** Asks the terminal and says what it answered. */
  ask(query) {
    process.stdin.setRawMode(true);
    answered = (answer) => {
      process.stdin.setRawMode(false);
      answered = null;
      out(`answer=${JSON.stringify(answer)}\n`);
    };
    out(JSON.parse(query));
  },
};

process.on('SIGINT', () => {
  clearInterval(counting);
  out('interrupted\n');
});
process.stdout.on('resize', () => out(`size=${process.stdout.columns}x${process.stdout.rows}\n`));

// On Windows Node tells of a new size only while a program reads keys one by one.
if (process.platform === 'win32') setInterval(() => process.stdout._refreshSize(), 50);

process.stdin.setEncoding('utf8');
let rest = '';
process.stdin.on('data', (data) => {
  if (answered) return answered(data);
  const lines = (rest + data).split(/\r\n?|\n/);
  rest = lines.pop();
  for (const line of lines) {
    const [name, ...args] = line.split(' ');
    commands[name]?.(...args);
  }
});

const { TEST_VALUE, MINDAL_APP_PID, TEST_REPORT } = process.env;
// To a file: a terminal would wrap it.
if (TEST_REPORT) {
  const about = { args: process.argv.slice(2), cwd: process.cwd(), value: TEST_VALUE, appPid: MINDAL_APP_PID, tty: process.stdin.isTTY, env: Object.keys(process.env) };
  writeFileSync(TEST_REPORT, JSON.stringify(about));
}
out(`size=${process.stdout.columns}x${process.stdout.rows} ready\n`);
