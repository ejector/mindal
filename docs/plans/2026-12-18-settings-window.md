# Settings window

## Specification

### Goal
Let a user see and change Mindal's settings in a settings window, without editing settings.yaml.

### Requirements
- A separate settings window (its own OS window, not a panel in the main window) opens with Cmd+, (Ctrl+, on Windows/Linux) and with a "Settings…" item (the app menu on macOS, File elsewhere); a second open focuses the same window.
- It shows all settings of SETTINGS, grouped: Terminal (font family, font size, theme), Session bar (height, text size, colour), Notifications (blocked / done checkboxes, sound), Restore (on/off, program list).
- Controls fit each kind: number fields within the allowed range, a colour picker, checkboxes, a theme dropdown (dark, light and the files in themes/), a text field for the font list and the program list.
- A change applies at once (no Save/Cancel buttons): it is written to settings.yaml (comments and unknown keys kept) and the open terminal changes as today when the file changes.
- An edit of settings.yaml or `mindal settings set` while the window is open updates its fields.
- A key with an error in the file shows the error next to its field; changing the field fixes it.
- An invalid value typed into a field is not saved and shows why.
- An "Open settings.yaml" button opens the file in the default editor.

### Out of scope
The bar template (bar.txt), a theme editor, new settings, a `mindal settings open` command, a search over the settings.

### Acceptance criteria
- Cmd/Ctrl+, and the menu item open the window; a second press focuses it.
- Changing terminal.font-size or terminal.theme in the window changes the open terminal at once, and settings.yaml holds the new value with its comments kept.
- `mindal settings set bar.height 30` while the window is open shows 30 in its field.
- A settings.yaml with a wrong bar.color shows the error next to the colour field.
- E2E tests cover the above with screenshots on every OS; typecheck, unit, integration and E2E pass.

## Architecture

### Overview
A second page, `settings.html`, shown in its own BrowserWindow that main creates on demand and keeps one of. The page reads the settings through the existing preload API (`window.mindal.invoke`, `onEvent`), writes one setting per change through a new bridge method that does exactly what `mindal settings set` does (edit the text with `setSettingInText`, write it atomically through a symbolic link), and the core's existing watcher re-reads the file and sends `settings.changed`, which updates the main window (as today) and the settings window's fields.

```
settings page ──invoke('app.setSetting', {key, value})──▶ WindowBridge ──writeSetting(dataDir)──▶ settings.yaml
      ▲                                                                                              │
      └──────────── settings.changed (EventMessage) ◀── Model ◀── core's settings watcher ◀───────────┘
                                                        └──▶ main window applies it (unchanged)
```

### Core: one writer for the CLI and the window (`src/core/settings.ts`)
- `writeSetting(dataDir, key, valueText): SettingsState` — moved out of the CLI's `settings set`: reads the file (`readSettingsText`, the default text when there is none), `setSettingInText`, creates the data folder, `atomicWrite(linkTarget(path), edited, mode of the file or 0o644)`, returns `withTerminalTheme(dataDir, parseSettings(edited))`. Throws `MindalError('invalid_params')` for an unknown key, a wrong value, an unparsable file or a shared anchor (as today). `mindal settings set` calls it; its output and messages stay the same.
- `settingsProblems(state): { key: string | null; text: string }[]` — the state's `errors` with the setting each is about, decided next to the code that writes them: `settings.yaml: <key> must be …` → that key, `themes/<file>: …` → `terminal.theme`, the rest (broken YAML, unknown keys, a section or root that is not a map, an unreadable file) → `null`. `SettingsState.errors` stays a `string[]` (it is public: `settings.changed`, `mindal settings --json`). A unit test covers each kind of error the module writes.
- `SettingSpec` gains `min?`/`max?` (numbers) for integer settings, for the window's number fields.
- `themeNames(dataDir): string[]` — the names of `themes/*.json` that `terminal.theme` accepts (`[A-Za-z0-9_-]+`), sorted; an unreadable or missing folder gives `[]`.

### Main
- `src/main/app-page.ts`: `appPage(isPackaged, env, mainDir, name = 'index')` also gives the settings page (`../renderer/settings.html`, or `<ELECTRON_RENDERER_URL>/settings.html`). `isAppPage` is unchanged; callers that must accept either page check both (`ipc.ts`).
- `src/main/settings-window.ts` (new, Electron): `createSettingsWindow({ page, background })` — a normal BrowserWindow (system frame and title bar on every OS, title "Settings", about 640×720, min 480×400, resizable), same webPreferences as the main window (the shared preload, sandbox, context isolation), no menu bar off macOS (`removeMenu()`), navigation allowed only to its own page, `setWindowOpenHandler` deny, shown on `ready-to-show`. Closing it destroys it (no hide-to-tray).
- `src/main/index.ts`: `settingsWindow: BrowserWindow | null`; `openSettings()` reveals the existing one (restore, show, focus) or creates it; it is closed with the app on quit (it does not block the quit). Menu commands: `sendCommand` sends to the main window, except `session.close` while the settings window is focused, which closes the settings window (Cmd+W closes a macOS Settings window). The Edit items are roles (cut, copy, paste, select all, undo, redo), not commands: they act on the focused window's contents, so in the settings window they edit its focused field and never reach a terminal; off macOS the settings window has no menu and Chromium's own editing keys (Ctrl+C/V/X/A/Z) work in its fields.
- `src/main/menu.ts`: `MenuOptions` gains `openSettings: () => void`. A "Settings…" item, id `settings.open`, accelerator from the shortcut table: on macOS in an explicit app menu replacing the `appMenu` role (about, separator, Settings…, separator, services, separator, hide, hide others, show all, separator, quit — the role's items, with the same labels); off macOS in File before Quit (separator around it). Its click calls `openSettings()` directly. The page menu (`pageMenu`, `findMenuItem`) keeps skipping the macOS app menu (`isAppMenu` matches it by its id `app` as well as by role).
- `src/main/ipc.ts`: messages are answered from the main page and the settings page (`pages: AppPage[]`); each window's contents keep their own `WindowBridge` as today.
- `src/main/bridge.ts`: `BridgeOptions` gains `openSettings` and `openPath`; the settings methods use `core.dataDir`. New methods:
  - `app.settings` → `{ path, state: SettingsState, problems: settingsProblems(state), themes: string[] }` (`themeNames`).
  - `app.setSetting {key: string, value: string}` → `writeSetting(dataDir, key, value)`; its `invalid_params` error goes back to the page as is.
  - `app.openSettingsFile` → `ensureSettingsFile(dataDir)`, then `openPath(path)` (Electron's `shell.openPath`); when it returns an error (no app for `.yaml`, common on macOS and Windows), `showItemInFolder(path)` (Electron's `shell.showItemInFolder`) and the error goes back as an `internal` error with that text, which the page shows. E2E replaces `shell.openPath` / `shell.showItemInFolder` through `app.evaluate` (Linux CI would run xdg-open).
  - `app.openSettings` → `openSettings()` (the main window's Cmd/Ctrl+, key).

### Shortcut (`src/preload/commands.ts`)
- New `CommandName` `settings.open`, label `Settings…`, `mac: 'Cmd+,'`, `other: 'Ctrl+,'` (VS Code's keys). Being in `SHORTCUTS`, it joins `appAccelerators`, so xterm.js lets it through and the page catches it; it takes Ctrl+, from the programs off macOS, as VS Code does. `shortcuts.ts` maps `,` to its key code if needed. The main window's renderer runs it as `invoke('app.openSettings')` (`runCommand`); the settings page catches the same key (it is already open: nothing to do). On macOS the settings page also catches Cmd+W and closes its own window (`window.close()`), as the menu path does for a real key press, so E2E can press it. Pages catch the key themselves because Playwright's keys never reach menu accelerators (and on macOS not the app menu's key equivalents), so E2E presses the key in the page on every OS.

### Renderer: the settings page
- `src/renderer/settings.html` + `src/renderer/settings-page.ts` (DOM) + `src/renderer/settings.css` (the app's dark UI colours and font, as the sidebar). Built as a second renderer input (`electron.vite.config.ts`: `renderer.build.rollupOptions.input` = index and settings).
- `src/renderer/settings-form.ts` (no DOM, unit-tested):
  - `SETTINGS_FORM`: the groups in order — Terminal (`terminal.font-family`, `terminal.font-size`, `terminal.theme`), Session bar (`bar.height`, `bar.font-size`, `bar.color`), Notifications (`notifications.statuses`, `notifications.sound`), Restore (`restore.enabled`, `restore.commands`) — each field with its key, label, control kind (`number`, `text`, `color`, `checkbox`, `statuses` = one checkbox per `NOTIFY_STATUSES` item, `theme`) and its description from the spec's comment / range (from `SETTINGS`, `settings-table.ts`). A unit test checks every `SETTINGS` key has exactly one field.
  - `fieldText(spec, value)`: a value as the field shows it (a list as `a, b`, a colour as `#rrggbb` for the picker).
  - `valueText(field, input)`: what the field sends to `app.setSetting` (the CLI's text form: numbers as typed, `true`/`false`, a list joined by `,` (`''` for none), a colour as typed).
  - `problemsByKey(problems)`: `app.settings`' problems grouped by key; those with `key: null` the page shows above the groups.
  - `themeChoices(themes, current)`: `dark`, `light`, the theme files, and the current value when it names a missing file.
- Controls: number fields (text inputs with `inputmode=numeric` and the spec's range beside them), a text field for the font list and the program list (`claude, ssh`), checkboxes, a theme `<select>`, a colour picker with a hex text field next to it.
- Applying: a field writes on its `change` event (a checkbox or select at once; a number, text or colour on Enter or leaving the field; the picker when it closes). A rejected value keeps the typed text and shows the error message under the field; the file is not changed. An accepted one clears the field's error. A field that shows a problem also writes on Enter or on leaving it when its text did not change (confirming the default shown fixes the file).
- Updating: the page loads with `app.settings`, and calls `app.settings` again on every `settings.changed` (the event carries no problems keyed by setting nor the theme list) and on window focus (new theme files). On a change every field that is not being edited (not focused, or focused without unsaved text) takes the file's value, and the errors are shown again.
- A file that does not parse (a half-done hand edit): its YAML problem is shown at the top (a problem without a key), the fields show the defaults in use, and a change is refused by `setSettingInText` as `mindal settings set` refuses it (the message under the field); the file is never rewritten over it.
- The terminal zoom (Cmd/Ctrl =/-/0) is not a setting: the font size field shows the file's value, and a change of it ends the zoom, as an edit of the file does today (README says so).
- "Open settings.yaml" button at the top, next to the file's path: `app.openSettingsFile`; a failure shows its message.

### Tests
- Unit: `settings-form.test.ts` (every key has a field, field/value text per kind, errors by key, theme choices), `settings.test.ts` (`writeSetting`: comments kept, through a link, a wrong value leaves the file, `themeNames`), `menu.test.ts` (Settings… in the macOS app menu and in File elsewhere, its accelerator, the page menu skips the explicit app menu), `commands`/`shortcuts` tests (Cmd+, / Ctrl+,), `app-page.test.ts` (the settings page), `bridge.test.ts` (`app.settings`, `app.setSetting` writes and errors, `app.openSettingsFile`, `app.openSettings`).
- CLI integration: `settings set` unchanged (existing tests).
- E2E `tests/e2e/settings-window.spec.ts`: opens with Cmd/Ctrl+, from the main window and with the menu item (clicked from main through `Menu.getApplicationMenu().getMenuItemById('settings.open')`), a second open keeps one window and focuses it; font size 16 and theme light set in the window change the main window's terminal (as `terminal-look.spec.ts` checks) and `settings.yaml` holds them with the default comments; `mindal settings set bar.height 30` shows 30 in the window; a `settings.yaml` with `color: red` under `bar` shows the error under the colour field; an invalid typed value (bar.height 99) shows its message and leaves the file; a field showing a problem is fixed by confirming the shown default with Enter; text pasted into a settings field (clipboard set in main, the paste key pressed in the page off macOS, on macOS the paste role run from main on the focused window, `webContents.paste()`, since `MenuItem.click()` runs no role there) lands in the field and not in the terminal; Cmd+W closes the settings window on macOS; screenshots `settings-window-*.png`. Runs on every OS (the keys per OS through `testShortcut`-style helpers already in `helpers.ts`).

### Docs
`ARCHITECTURE.md` (the settings window, the new bridge methods, `writeSetting`, the second page), `AGENTS.md` (source layout: `src/main/settings-window.ts`, `settings.html`, `settings-page.ts`, `settings-form.ts`, `settings.css`; the E2E note), README (the settings window and Cmd/Ctrl+, in the Settings section and the shortcut table; the zoom line above).

### Project's user
- PROJECT_USER: a person using the Mindal desktop app (macOS, Windows, Linux) to run terminals and Claude Code agents; today they change its look and behaviour by editing `<dataDir>/settings.yaml` or running `mindal settings set`.
- USER_FACING: yes

## Tasks

### Task 1: Core: one settings writer, problems by key, numeric limits, theme names
- [x] `writeSetting(dataDir, key, valueText)` in `src/core/settings.ts` (read or default text, `setSettingInText`, data folder created, `atomicWrite(linkTarget(path), …, the file's mode or 0o644)`, returns the parsed state with the theme read); `fileMode` moves with it
- [x] `mindal settings set` uses `writeSetting`; its output, messages and exit codes stay the same (existing CLI integration tests pass unchanged)
- [x] `settingsProblems(state)` → `{ key: string | null; text: string }[]` (a key's wrong value → that key, `themes/<file>: …` → `terminal.theme`, the rest → `null`); `SettingsState.errors` unchanged
- [x] `SettingSpec.min`/`max` (numbers) for integer settings
- [x] `themeNames(dataDir)`: sorted names of `themes/*.json` matching `[A-Za-z0-9_-]+`; `[]` without the folder
- [x] Unit tests: `writeSetting` (comments and unknown keys kept, through a symbolic link, no file → the default text with the value, a wrong value or an unparsable file leaves the file), `settingsProblems` for each kind of error the module writes, `themeNames`, `min`/`max`

### Task 2: The settings window in main, its page entry and IPC
- [x] `electron.vite.config.ts`: a second renderer input `settings.html` (with a minimal `src/renderer/settings.html` and `settings-page.ts` placeholder, filled in Task 4)
- [x] `app-page.ts`: the settings page (file and dev-server URL); unit tests in `app-page.test.ts`
- [x] `src/main/settings-window.ts`: `createSettingsWindow` (system frame, title "Settings", ~640×720, min 480×400, shared preload and webPreferences, `removeMenu()` off macOS, navigation only to its page, window-open denied, shown on `ready-to-show`, closing destroys it)
- [x] `ipc.ts`: messages from the main page and the settings page are answered (`pages: AppPage[]`)
- [x] `bridge.ts`: `openSettings`, `openPath`, `showItemInFolder` options (the data folder is `core.dataDir`); methods `app.settings` (`{path, state, problems, themes}`), `app.setSetting {key, value}` (`writeSetting`, `invalid_params` passed back), `app.openSettingsFile` (`ensureSettingsFile`, `openPath`; on its error `showItemInFolder` and an `internal` error with the text), `app.openSettings`; `bridge.test.ts` cases for each
- [x] `index.ts`: one `settingsWindow`; `openSettings()` reveals it or creates it; it does not block quitting; `sendCommand` sends commands to the main window, and `session.close` with the settings window focused closes it

### Task 3: Settings… in the menu and Cmd/Ctrl+, (user-facing)
- [x] `commands.ts`: `settings.open` (`Settings…`, `Cmd+,` / `Ctrl+,`); `shortcuts.ts` matches `,`; the main window's `runCommand` invokes `app.openSettings`
- [x] `menu.ts`: `MenuOptions.openSettings`; macOS: an explicit app menu (id `app`: About, Settings…, Services, Hide, Hide Others, Show All, Quit, with the role's labels; Quit still through `app.quit()`); elsewhere File → Settings… before Quit; the item's click calls `openSettings()`; `isAppMenu` also matches id `app`, so the page menu still skips it
- [x] Unit tests: `menu.test.ts` (Edit's cut, copy, paste, select all, undo and redo stay roles, not commands; item place and accelerator per OS, the page menu under `MINDAL_TEST_PAGE_MENU` unchanged on macOS, File's new item off macOS), commands and shortcuts tests (Cmd+, / Ctrl+,)
- [x] Existing title-bar and menu E2E keep passing (the page menu's File gains Settings… off macOS; update the expected items there)

### Task 4: The settings page (user-facing)
- [x] `src/renderer/settings-form.ts` (no DOM): `SETTINGS_FORM` (groups Terminal, Session bar, Notifications, Restore; key, label, kind, description), `fieldText`, `valueText`, `problemsByKey`, `themeChoices`; `tests/unit/settings-form.test.ts` (every `SETTINGS` key has exactly one field, text per kind incl. `#fff` → `#ffffff` for the picker, lists, problems by key, theme choices with a missing current file)
- [x] `settings.html`, `settings-page.ts`, `settings.css`: the path and the "Open settings.yaml" button at the top, the problems without a key under it, the four groups with their controls (number fields as text with their range, text fields, checkboxes, theme select, colour picker with a hex field), each field's description and its error line
- [x] Applying on `change` through `app.setSetting`; a rejected value keeps the typed text and shows the message; an accepted one clears it; a field showing a problem also writes on Enter, or when the focus moves to another field, when unchanged; an unparsable file's change is refused with the message (never rewritten)
- [x] `app.settings` on load, on every `settings.changed` and on window focus; fields being edited are not overwritten
- [x] Keys: Cmd/Ctrl+, does nothing in the page (already open); on macOS Cmd+W closes the window
- [x] Renderer typecheck (`src/renderer/tsconfig.json` covers the new files)

### Task 5: E2E, docs
- [x] `tests/e2e/settings-window.spec.ts`: opens with Cmd/Ctrl+, in the main window and with the menu item (clicked from main by id), a second open keeps one settings window and focuses it; font size 16 and theme light set in the window change the main window's terminal and `settings.yaml` holds them with the default comments; `mindal settings set bar.height 30` shows 30; `bar.color: red` in the file shows the error under the colour field, and choosing a colour fixes it; `bar.height 99` typed shows its message and leaves the file; confirming the shown default with Enter fixes a field's problem; pasted text lands in the field, not the terminal (paste key in the page off macOS, on macOS the paste role run from main on the focused window's `webContents.paste()`); "Open settings.yaml" with `shell.openPath` replaced in main; Cmd+W closes the window on macOS; screenshots `settings-window-*.png`; keys per OS, run on macOS only (the Windows and Linux paths are left to CI)
- [x] `ARCHITECTURE.md` (the settings window, second page, bridge methods, `writeSetting`, `settingsProblems`), `AGENTS.md` (source layout, the E2E notes, a link to `docs/plans/2026-12-18-settings-window.md` in its list of plans), `README.md` (the settings window in the Settings section, a shortcut table row "Settings… | ⌘, | Ctrl+,", and the line that the font size field shows the file's value and a change of it ends the ⌘=/⌘- zoom)
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e` pass on macOS (Windows and Linux left to CI); look at the screenshots

## Decisions

- The settings window is a separate OS window, not a panel in the main window. Why: the terminal stays visible, so a change of font or theme is seen at once (like the Settings window of macOS apps).
- A change applies at once, without Save/Cancel. Why: an edit of settings.yaml already applies at once; macOS Settings windows and VS Code's settings work so.
- Cmd+, (Ctrl+, on Windows and Linux) and "Settings…" in the macOS app menu, in File elsewhere. Why: like VS Code; Ctrl+, is taken from the programs in the terminal, as VS Code takes it.
- Not done: a "Settings…" item in the tray menu. Why: beyond the task.
- The key Cmd/Ctrl+, is caught by the pages (main window and settings window) as well as by the menu item. Why: Playwright's keys never reach menu accelerators, and the E2E criterion needs the key on every OS.
- `SettingsState.errors` stays a `string[]`; the window gets the problems with their keys from a separate `settingsProblems()` in core. Why: `errors` is public (`settings.changed`, `mindal settings --json`).
- "Open settings.yaml" creates the file when missing and, when no app opens `.yaml`, shows the file in its folder and the error message. Why: `.yaml` often has no default app on macOS and Windows.
- The window and `mindal settings set` write through one core function `writeSetting()`. Why: links, file mode and a missing file must behave the same.
- Fields being edited are not overwritten by `settings.changed`; colour, text and number fields write on `change`, not on every keystroke. Why: a half-typed value (font size 1 on the way to 14) would be refused or applied and wiped.
- The settings page re-fetches `app.settings` on every `settings.changed`. Why: the event carries no per-setting problems or theme list, and `settingsProblems` uses Node APIs.
- On macOS the settings page catches Cmd+W itself and closes its window. Why: Playwright's keys never reach the app menu's key equivalents, so the E2E check needs the page to handle it.
- Not done: checking how the settings window opens while the main window is in full screen on macOS (`fullscreenable: false`). Why: beyond the task.
- A field that shows a problem or a refusal writes its value on Enter, or when the focus moves to another field, even when unchanged; not when the window loses the focus or "Open settings.yaml" is clicked. Why: confirming the default shown must fix the file's error, while switching to the editor must not overwrite the value being written there by hand.
- The Edit items stay roles acting on the focused window, so paste in the settings window goes into its field; an E2E check covers it. Why: a paste meant for a field must never reach a terminal running an agent.
- Not done: quitting with Ctrl+Shift+Q from the settings window off macOS (it has no menu). Why: beyond the task; Alt+F4 and the main window still work.
- The macOS E2E paste check runs the paste role from main (`webContents.paste()` of the focused window). Why: Electron's `MenuItem.click()` runs no role on macOS.
- `menu.test.ts` checks that Edit's items stay roles, beside the E2E paste check. Why: a later change that turned Paste into a command sent to the main window would paste into a terminal, and `webContents.paste()` alone would not catch it.
- `themeNames()` leaves out `themes/dark.json` and `themes/light.json`, and files whose name `terminal.theme` does not accept. Why: `dark` and `light` always name the built-in themes, so such files can never be chosen and would show twice in the theme list.
- `settingsProblems()` tells a wrong value's key by the exact start of the problem `parseSettings` writes for it (`settings.yaml: <key> must be <allowed>; `), built by the same helper. Why: the text and its key cannot drift apart, and `errors` stays a plain list.
- `app.setSetting` answers `{ok}`, and the settings window takes the new values from `settings.changed`. Why: one path for every change (the window, the CLI, a hand edit), so the window never shows a value the Model does not use.
- A crashed settings window is not reloaded; closing it and opening Settings again makes a new one. Why: it holds no state of its own, unlike the main window's terminals.
- The macOS app menu is written out (id `app`, the `appMenu` role's items with their roles) and titled `Mindal` in the template. Why: Settings… must sit after About, which the role cannot do; macOS titles the first menu with the app's name whatever its label.
- Cmd/Ctrl+, matches the character `,` the layout gives, as letters do, and the physical `Comma` key only when that key gives a letter of another script. Why: Shift is not part of the key, so the character is stable; matched by key code, AZERTY's Ctrl+, (on `KeyM`) would not open Settings off macOS while its Ctrl+; would be taken from the program, and Dvorak's `Comma` key (`w`) would match Close Session and Settings at once.
- A refused checkbox, status or theme choice goes back to the file's value; refused typed text stays in its field with the reason. Why: a checkbox must not show a value the file does not hold, while typed text is kept to be corrected (VS Code's settings editor keeps an invalid value with its message).
- A field takes a value from the file only when that setting's value in the file changed (and it is not being edited); a refresh that leaves the setting alone keeps a refused text and its message. Why: window focus or another setting's change must not wipe the text being corrected.
- A checkbox's description is its label, beside the box, under the setting's name. Why: like VS Code's settings editor; clicking the sentence toggles the box.
- The theme list shows `Dark` and `Light` first, then the theme files by name, and a missing file as `<name> (missing)`. Why: the list shows what the file says, even when the file it names is gone.
- Not done: when a long value is replaced by a shorter one, the comment after it keeps its old column (a wide gap), in the window as with `mindal settings set`. Why: beyond the task; the CLI writes it the same way today.
- Only typed fields (text, number, hex colour) confirm the value shown; a problem on a checkbox, the statuses or the theme is fixed by choosing a value. Why: a choice has no Enter to confirm with, and choosing the value shown writes nothing.
- A value refused because settings.yaml did not parse (or was not a map) loses its message once the file reads again; the field then shows the file's value, or, while it is being edited, keeps the typed text for Enter to write. Why: the window must not show an error the file no longer has, nor a value the file does not hold.
- Number fields are text fields (`inputmode=numeric`) with their range beside them. Why: `type=number` gives an empty value for text that is not a number, so its refusal could not show what was typed.
- The colour picker puts its colour into the hex field only when it closes with a choice (`change`). Why: a cancelled picker must not leave a colour in the field that the file does not hold.
- The notification statuses' name labels the group of boxes (`role=group`), not the first box. Why: clicking the name must not toggle Blocked, and a screen reader must not read the name as that box's.
- Not done: the E2E tests' Windows and Linux paths (Ctrl+, and Ctrl+V pressed in the page, window focus under xvfb/openbox and on Windows) have not run; only macOS was run. Why: they run in CI, which needs the branch pushed, and pushing is the owner's decision.
- `app.setSetting` writes `settings.yaml` synchronously on main's event loop (`writeSetting`: read, atomic write, fsync). Why: a setting change is a rare user action, and `mindal settings set` writes the same way; one write path keeps both alike.
- The settings window's bridge sends only `settings.changed` (`IpcPage.events`). Why: the settings page acts on nothing else, and every other Model event would be IPC for nothing.
- A window's bridge resets only when its contents starts navigating to its own page (the page it first served). Why: a navigation to the other app page is cancelled and must not drop what the page attached.
- A second open before the settings window has first shown does nothing; the window shows itself, focused, once painted (`ready-to-show`). Why: revealing it earlier would show an empty window.
- The main window and the settings window keep to their page through one helper (`keepToPage()` in `window.ts`). Why: the navigation rules must not drift apart between the two windows.
- The messages about the whole file or a section (`parseSettings`' "defaults are used" problems, `setSettingInText`'s file refusals) are built and recognised in `settings-table.ts`, which core and the settings page both import. Why: the page must not rebuild core wording itself.
- Enter confirming the default shown counts as done only once the write succeeds. Why: a refused fix must be retried with Enter.
- The E2E tests follow a hand-written `settings.yaml` through the watcher's `settings.changed` and poll for it. Why: window focus re-reads the Model, which only the watcher updates.
- Not done: the acceptance criterion "E2E tests cover the above with screenshots on every OS; typecheck, unit, integration and E2E pass" is met on macOS only (typecheck, 1302 unit and integration tests, 111 E2E with the settings-window screenshots pass); Ubuntu and Windows have not run. Why: they run in CI, which needs the branch pushed, and pushing is the owner's decision.
- `terminal.shell` is a text field "Shell" in the Terminal group. Why: every setting has exactly one field, and the value may be a path or a command line, which a list of choices cannot hold.
