# Mindal

An open, cross-platform terminal for working with agents. A sidebar lists workspaces and their
sessions; the terminal of the selected session is on the right. Agents running in sessions
(primarily Claude Code) use the `mindal` CLI to create sessions, drive them and wait for their
statuses, which the sidebar shows.

Status: early development. See [the design](docs/plans/2026-12-07-mindal-design.md) and
[`ARCHITECTURE.md`](ARCHITECTURE.md).

## Requirements

- Node.js 20.19 or newer
- macOS (Linux and Windows are supported by the code but not yet verified)

## Install and run

```sh
npm install
npm start
```

## Tests

```sh
npm run typecheck   # TypeScript
npm test            # unit + integration tests
npm run test:e2e    # end-to-end tests against the Electron app
```
