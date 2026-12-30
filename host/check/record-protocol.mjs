// Records what a `mindal-host` and its client say to each other, for
// `tests/integration/host-client.test.ts`: `node host/check/record-protocol.mjs` starts
// `out/host/mindal-host` and writes `host/check/protocol-<number>.json`, a list of conversations.
// Each is a list of `[from, type, payload]`: `from` is "client" or "host", the payload is text, or
// `{base64}` when it is none. A file that is there is not written again: hosts of that protocol may
// still run somewhere, and Mindal has to understand them as they were. The client here is written
// apart from Mindal's own, so that the two do not make the same mistake. The repository is public:
// what the programs print is made up here.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOST = join(import.meta.dirname, '..', '..', 'out', 'host', 'mindal-host');
const folder = mkdtempSync(join(tmpdir(), 'mh-'));

const [HELLO, INPUT, RESIZE, THEME, NOTE, WATCH, SCREEN, HISTORY, TEXT, PRINT, SYNC, HANGUP, END] = Array.from({ length: 13 }, (_, i) => i + 1);
const color = (digits) => `#${digits.repeat(6 / digits.length)}`;
const theme = { foreground: color('c'), background: color('1e'), cursor: color('f'), ansi: Array.from({ length: 16 }, (_, i) => color(i.toString(16))) };

/** Runs a host; `talk` gets `say(type, content)` and `hear(type, text?)`, which waits for a frame. */
async function record(request, talk) {
  const host = spawn(HOST, [folder, 's_recorded'], { detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
  host.stdin.end(JSON.stringify({ cwd: '/', env: { PATH: '/usr/bin:/bin' }, cols: 40, rows: 6, theme, ...request }));
  let line = '';
  for await (const data of host.stdout) line += data;
  const { socket: path, token, protocol } = JSON.parse(line);

  const conversation = [];
  let received = Buffer.alloc(0);
  let heard = 0;
  let wake = () => {};
  const socket = connect(path);
  socket.on('data', (data) => {
    received = Buffer.concat([received, data]);
    while (received.length >= 5 && received.length >= 5 + received.readUInt32LE(1)) {
      const payload = received.subarray(5, 5 + received.readUInt32LE(1));
      const text = payload.toString();
      conversation.push(['host', received[0], Buffer.from(text).equals(payload) ? text : { base64: payload.toString('base64') }]);
      received = received.subarray(5 + payload.length);
    }
    wake();
  });
  const say = (type, content) => {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    conversation.push(['client', type, text.replace(token, 'the token')]);
    const head = Buffer.alloc(5);
    head[0] = type;
    head.writeUInt32LE(Buffer.byteLength(text), 1);
    socket.write(Buffer.concat([head, Buffer.from(text)]));
  };
  const hear = async (type, text = '') => {
    for (;;) {
      for (; heard < conversation.length; heard++) {
        const [from, got, payload] = conversation[heard];
        if (from === 'host' && got === type && (payload.base64 ?? payload).includes(text)) return void heard++;
      }
      await new Promise((resolve) => (wake = resolve));
    }
  };
  say(HELLO, { protocol: 1, token });
  await talk(say, hear);
  await new Promise((resolve) => socket.on('close', resolve));
  return { protocol, conversation };
}

const script = String.raw`printf '\033]0;a title\007\033]7;file://host/work\033\\\033]133;A\007$ \033[?2004h'
read line; printf '\033]133;C\007\033[31mgot %s\033[0m\n' "$line"; while :; do sleep 1; done`;
const program = { program: '/bin/bash', args: ['--noprofile', '--norc', '-c', script], text: 'before\r\n', note: { status: 'idle' }, runId: 'run', nonce: 'nonce' };

try {
  const recorded = [
    await record(program, async (say, hear) => {
      await hear(67);
      say(RESIZE, { cols: 50, rows: 8 });
      say(THEME, theme);
      say(NOTE, { status: 'working', message: 'тест 😀' });
      say(SCREEN, { id: 1 });
      await hear(69);
      say(INPUT, 'пример\r');
      await hear(65, 'got');
      say(HISTORY, { id: 2 });
      await hear(70);
      say(WATCH, { on: false });
      say(TEXT, { id: 3 });
      await hear(71);
      say(TEXT, { id: 4, lines: 1 });
      await hear(71);
      say(WATCH, { on: true });
      say(HANGUP, {});
      await hear(74);
      say(PRINT, { text: '\r\n[Session exited]\r\n' });
      await hear(65, 'exited');
      say(SYNC, { id: 5 });
      await hear(72);
      say(END, {});
    }),
    await record({ program: '/nowhere/program' }, async (say, hear) => {
      await hear(75);
      say(END, {});
    }),
  ];
  const file = join(import.meta.dirname, `protocol-${recorded[0].protocol}.json`);
  if (existsSync(file)) throw new Error(`${file} is there: hosts that speak it may still run, so it stays as it is`);
  const lines = recorded.map(({ conversation }) => `[\n${conversation.map((frame) => `    ${JSON.stringify(frame)}`).join(',\n')}\n  ]`);
  writeFileSync(file, `[\n  ${lines.join(',\n  ')}\n]\n`);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
