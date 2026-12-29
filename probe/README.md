# Probe: does a program outlive the app that started it?

A throwaway check, not part of Mindal. `host` holds a program in a PTY and serves it on a named
pipe (Windows) or a Unix socket. `probe.mjs` starts it from Node and from Electron, lets the
starter quit or kills it, then connects again and checks that the shell still runs, shows what it
printed meanwhile, takes Ctrl+C and input, and leaves no process behind after `exit`.

    npm install && cargo build --release && node probe.mjs
