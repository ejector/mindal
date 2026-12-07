// Spawns a tiny command through node-pty and prints {output, exitCode} as JSON.
// Run under plain Node or Electron as Node (ELECTRON_RUN_AS_NODE=1).
const pty = require('node-pty');

const isWindows = process.platform === 'win32';
const file = isWindows ? 'cmd.exe' : '/bin/sh';
const args = isWindows ? ['/d', '/c', 'echo ok'] : ['-c', 'echo ok'];

const child = pty.spawn(file, args, { name: 'xterm-256color', cols: 80, rows: 24, cwd: process.cwd(), env: process.env });
let output = '';
child.onData((data) => {
  output += data;
});
child.onExit(({ exitCode }) => {
  process.stdout.write(JSON.stringify({ output, exitCode, versions: process.versions }));
  process.exit(0);
});
setTimeout(() => {
  process.stdout.write(JSON.stringify({ output, exitCode: null, error: 'timeout' }));
  process.exit(1);
}, 10_000);
