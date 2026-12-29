// Stands for Mindal, under Node or Electron: starts the host, connects, types a loop into the
// shell, then quits by itself (`quit`) or waits to be killed (`kill`).
const { spawn } = require('node:child_process');
const net = require('node:net');
const [how, path, loop, ...host] = JSON.parse(process.env.PROBE);
const electron = process.versions.electron ? require('electron') : null;

async function main() {
  if (electron) await electron.app.whenReady();
  const child = spawn(host[0], host.slice(1), { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', (error) => { console.log(`host failed: ${error.message}`); process.exit(1); });
  child.on('exit', (code) => console.log(`host exited early: ${code}`));
  child.unref();
  let socket;
  for (let i = 0; !socket && i < 100; i++) {
    socket = await new Promise((done) => {
      const s = net.connect(path, () => done(s));
      s.on('error', () => setTimeout(done, 100));
    });
  }
  let seen = '';
  socket.on('data', (data) => {
    seen += data;
    if (!seen.includes('tick 3')) return;
    seen = '';
    socket.removeAllListeners('data');
    console.log(`READY ${child.pid}`);
    if (how === 'quit') setTimeout(() => (electron ? electron.app.quit() : process.exit(0)), 300);
  });
  setTimeout(() => socket.write(loop), 3000);
}
main();
