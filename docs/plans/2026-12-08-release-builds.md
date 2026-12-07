# Release builds on GitHub Releases

## Goal

Mindal ran only from source. Pushing a tag `vX.Y.Z` now builds installers on GitHub Actions for
macOS, Windows and Linux and attaches them to a draft GitHub Release, which the owner publishes
by hand:

```
Mindal-X.Y.Z-arm64.dmg      macOS (Apple Silicon)
Mindal-Setup-X.Y.Z.exe      Windows x64
Mindal-X.Y.Z.AppImage       Linux x64, any distribution
mindal_X.Y.Z_amd64.deb      Ubuntu/Debian x64
```

`npm run dist` builds the installer of the current OS locally into `release/`.

## Tasks

- [x] electron-builder config (`electron-builder.yml`), `npm run dist`; `author`, `homepage`,
  `repository` in `package.json` (the `.deb` metadata)
- [x] Check the packaged macOS app: window, icons, node-pty, the `mindal` shim, the app name,
  the ad-hoc signature (`codesign --verify --deep --strict`)
- [x] Smoke test of the packaged app (`tests/packaged/smoke.spec.ts`, `npm run test:packaged`)
- [x] Release workflow (`.github/workflows/release.yml`)
- [x] README (download, first start per OS, releasing), `AGENTS.md`, `ARCHITECTURE.md`

## Decisions

- macOS builds are Apple Silicon (arm64) only and carry an ad-hoc signature (`identity: "-"`),
  no Developer ID and no notarization. Proposed by: user. Why: there is no Apple developer
  account; the README explains how to open the app the first time (right-click → Open, or
  `xattr -cr`). An arm64 app needs at least an ad-hoc signature to run.
- Windows gets an unsigned x64 NSIS installer that lets the user choose the folder (VS Code's
  user installer asks too); Linux gets x64 `.AppImage` and `.deb`. Proposed by: user (formats).
- No auto-update. Proposed by: user. Why: out of scope; on macOS it would need a signed app.
- electron-builder publishes nothing (`publish: null`); the workflow's last job uploads the
  files with `gh release` after all three builds passed the packaged smoke test. Proposed by:
  implementer. Why: nothing reaches the release from a build that does not start, and three
  parallel jobs do not race to create the same draft release.
- The tag must equal `v` + the `package.json` version, or the build fails. Proposed by:
  implementer. Why: the file names carry the `package.json` version.
- node-pty is unpacked from `app.asar` and not rebuilt (`npmRebuild: false`). Proposed by:
  implementer. Why: it loads a native module and starts helper executables, which must be real
  files; node-pty 1.x is N-API, so the binary `npm ci` installed loads in Electron as is.
- The CLI stays inside `app.asar`: the shim runs `<app.asar>/out/cli/mindal.js` with
  `ELECTRON_RUN_AS_NODE=1`, and Electron's Node reads asar (checked by the smoke test).
  Electron fuses keep their defaults, so RunAsNode stays on. Proposed by: implementer.
- `productName: Mindal` is set in `electron-builder.yml` only, never in `package.json`.
  Proposed by: implementer. Why: Electron's app name keys the `userData` folder, which is the
  data folder the CLI computes (`mindal`); the smoke test checks `app.getName()` is `mindal`.
- The smoke test is a Playwright `_electron` test with the packaged executable, reusing the E2E
  isolation (`isolatedEnv()`), not a separate script; on Windows it runs PowerShell (no
  `/bin/bash`) and calls `mindal.cmd` through cmd.exe. Proposed by: implementer. Why: one set
  of isolation rules for everything that starts Mindal.
- The release workflow also runs, without publishing, on pull requests that touch the packaging
  and by hand (`workflow_dispatch`). Proposed by: implementer. Why: a manual run needs the
  workflow on the default branch, and a packaging change should be checked on every OS before
  it is merged.
- The `.deb` maintainer is `ejector <ejector@users.noreply.github.com>`. Proposed by:
  implementer. Why: the `.deb` format requires a maintainer with an address; the GitHub noreply
  address of the repository owner keeps a private one out of the package.
