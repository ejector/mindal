# Session bar: per-session Claude plan, limits and cost

## Specification

### Goal
Show, for the selected session, what its Claude Code costs: the plan and either the subscription limits or the money spent. Shown as one compact line under the terminal whose content a user-editable template decides. (Reworks PR #1, which showed one global usage panel; this branch starts from PR #1's code, merged with the current `mindal-v1`.)

### Requirements
- Per session: the Claude Code running in a Mindal session reports to that session (`MINDAL_SESSION_ID`). Different sessions may use different accounts or plans (`CLAUDE_CONFIG_DIR`, `ANTHROPIC_API_KEY`). Claude outside Mindal reports nothing.
- The source stays Claude Code's status line (`mindal setup claude` installs it; a status line of the user's own is kept, and the setup says how to feed Mindal from it). The status line command `mindal bar report` reads the status line JSON and works out the plan:
  - API key in use (`ANTHROPIC_API_KEY` set, or `apiKeyHelper` in settings) → `API`;
  - Bedrock / Vertex / Foundry (`CLAUDE_CODE_USE_*`) → that provider's name;
  - otherwise `<config>/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json`), `oauthAccount`: `organizationType` (e.g. `claude_max`) and the rate-limit tier (e.g. `organizationRateLimitTier: default_claude_max_5x`) → `Pro`, `Max 5x`, `Max 20x`, `Team`, `Enterprise`, `Free`; `hasExtraUsageEnabled` → extra usage on;
  - heuristics when the format is not the expected one: an unknown `claude_xyz` type becomes `Xyz`, a tier with `20x`/`5x` adds it; no usable config → `rate_limits` present means `Subscription`, absent means `API`.
- Bar items: a small public set the window draws on one line, left-aligned:
  - `text` (with a colour),
  - `meter` (a part 0–1 drawn with `▰▱` pseudographics, coloured),
  - `countdown` (to a Unix time, Mindal counts it down every second: `1d 4h`, `2h 15m`, `15m 30s`, `45s`),
  - `separator`.
  Colours are named (default, dim, green, yellow, red, blue); each item may carry a tooltip.
- A template decides the items (no code, so nothing can be injected to run): a text file with one line per plan kind (`subscription`, `extra`, `api`, `cloud`, `free`). Text is shown as written; `{blocks}` are filled in: `{plan}`, `{5h}` (meter + countdown), `{5h.meter}`, `{5h.left}`, `{5h.used}`, `{5h.reset}`, the same for `{week…}`, `{cost}`, `{model}`, `{context}` (meter of the context left), `{context.left}`. A colour is given with `|`: `{model|blue}`, `{"any text"|red}`. A block without data disappears together with its part of the line (up to the next `│`). Mindal has a built-in default; `mindal bar customize` copies it to the data folder for editing (it is used from then on). An unknown block or a broken line shows as a red item. The skill explains the template and the item format, with examples (adding the model, the context left, the cost), so Claude can change it on request. A block with a new kind of data needs a Mindal update.
- The default template shows:
  - subscription: `Max 5x │ 5h ▰▰▰▰▱▱ 2h 15m │ Week ▰▰▰▰▰▱ 3d 4h` (the part left; yellow at 25 % left or less, red at 10 % or less);
  - subscription with extra usage on: the same plus `│ extra $4.20` (the session's estimated cost, tooltip says it is an estimate at API prices);
  - API / cloud provider: `API │ $1.84` (this Claude session's estimated cost);
  - free plan: the limits when Claude Code reports them, otherwise the plan name alone.
- The line is hidden when the selected session has no items (no Claude, or before its first report). The items are cleared when Claude Code in the session ends (its SessionEnd hook) and when the session's process exits or restarts. They are not saved across restarts.
- CLI: `mindal bar report` (status line command), `mindal bar show <session>` (the items as text, `--json` as items), `mindal bar set <session> --items <json>` and `mindal bar clear <session>` (any program may draw the line), `mindal bar customize`. The global usage of PR #1 (`usage.report`, `usage.get`, `usage.updated`, `usage show`, `usage` in `state.json`) is replaced.

### Out of scope
- Sharing limits between sessions of the same account: an idle session shows what its Claude last reported until its next answer.
- The real bill: costs are Claude Code's estimate at API prices.
- Other agents than Claude Code (the `bar set` command lets them draw the line themselves).

### Acceptance criteria
- Two sessions whose status lines report different plans (a Max subscription with limits, an API key with a cost) show different lines; switching sessions switches the line.
- A session without Claude has no line; the terminal gets the height. After Claude's SessionEnd hook the line disappears.
- The plan is read from a `.claude.json` in the session's `CLAUDE_CONFIG_DIR`; with a changed format, the heuristics still give a name; `ANTHROPIC_API_KEY` gives `API`.
- The countdown ticks every second; meters are drawn with `▰▱` and coloured by the part left.
- After `mindal bar customize` and an edit of the template (blocks moved, removed, added, own text, colours), the next report shows the edited line; an unknown block shows as a red item.
- `mindal bar set` / `show` / `clear` work from the CLI, with `--json`.
- Unit, integration and E2E tests (with screenshots) cover the above; typecheck and the existing tests pass; `ARCHITECTURE.md`, `AGENTS.md`, the skill and the plan's decisions are updated.

## Architecture

### Overview
Each session carries a **bar**: a list of items (`BarItem[]`) the window draws in one line under the terminal for the selected session. The Model owns it like a status: a field of `Session`, set by `session.setBar`, announced by a `session.bar` event, never saved. Anyone may set it (`mindal bar set`); Claude Code sets it through its status line: `mindal bar report` reads the status line JSON, works out the plan, fills the bar template (the built-in default or the user's `<dataDir>/bar.txt`) and sends the items to `$MINDAL_SESSION_ID`. PR #1's global usage (`Usage`, `usage.*`, `usage.updated`, `usage` in `state.json`, `usage-bar.ts`, `usage show`/`usage report`) is removed.

```
Claude Code (in a Mindal session) ── status line JSON on stdin ──▶ `mindal bar report` (CLI process, Claude's env)
   plan  = claudePlan(env, <config>/.claude.json, <config>/settings.json, statusLine)
   items = renderBarTemplate(template, {statusLine, plan}, now)   // <dataDir>/bar.txt, else built-in default
   items = parseBarItems(items)  (template errors → red text items)
   ──▶ session.setBar {session: $MINDAL_SESSION_ID, items} ──▶ Model: session.bar = items, emits `session.bar`
                                                                 ──▶ bridge ──▶ renderer: AppState → SessionBar (selected session)
SessionEnd hook (`status set idle --hook`) ──▶ also session.setBar [] ; session exit (`setExited`) ──▶ bar = []
```

### Components

**`src/core/bar.ts`** (new, no Node APIs: the renderer and the CLI import it)
- Types: `BarColor = 'default' | 'dim' | 'green' | 'yellow' | 'red' | 'blue'`;
  `BarItem =`
  - `{type: 'text', text: string, color?, title?}`
  - `{type: 'meter', value: number /* 0–1 */, width?: number /* cells, 1–20, default 6 */, color?, title?}`
  - `{type: 'countdown', to: number /* Unix seconds */, done?: string /* after `to`, default '—' */, color?, title?}`
  - `{type: 'separator'}`
  (Types live in `src/core/types.ts`, re-exported; `Session.bar: BarItem[]`.)
- `parseBarItems(value: unknown): BarItem[]` — validates and normalizes: an array of at most 32 items; known `type`; `text`/`title`/`done` strings, C0/C1 control characters removed, `text` at most 200 characters, `title` at most 500; `value` a finite number clamped to 0–1; `width` an integer clamped to 1–20; `to` a finite number; `color` one of the names; unknown keys are dropped (forward compatible: a newer program on an older Mindal still draws). Anything else throws `MindalError('invalid_params', <which item, what is wrong>)`.
- `meterText(value, width)`: `▰` × round(value·width) (at least one when value > 0) + `▱` for the rest.
- `formatRemaining(seconds)`: kept from PR #1 (`1d 4h`, `2h 15m`, `15m 30s`, `45s`).
- Items are drawn back to back; `text` keeps its spaces exactly (`white-space: pre`), a `separator` draws `│` (dim).
- `barItemText(item, now)` and `barText(items, now)`: the plain text of the line (items concatenated, separator `│`) — `mindal bar show` prints it, the window draws the same text per item.

**Model (`src/core/model.ts`)**
- `Session.bar: BarItem[]`, `[]` at creation and at `load` (not persisted: `SavedSession` omits `status` and `bar`; `exportState` strips it).
- `setBar(params {session, workspace?, items})` → `Session`: `parseBarItems`, stores, emits `session.bar` when the items changed (a deep-equal check: Claude reports after every message and an unchanged bar sends no event). `items: []` clears.
- `setExited` clears the bar (emits `session.bar` before `session.exited` if it was not empty). A closed session takes its bar with it.
- Removed: `usage`, `getUsage`, `reportUsage`, `ModelState.usage`.

**Protocol (`src/core/types.ts`, `api-server.ts`, `core.ts`)**
- Event `session.bar` (data: the session) replaces `usage.updated`; `EventData` back to workspace/session only; the `usage.updated` exceptions in `waitForSession` and `inWorkspace` go away (`session.bar` belongs to a session's workspace like `session.status`; `session.wait` ignores it as it ignores titles).
- Method `session.setBar` in the core's dispatch (the window and the CLI share it). `core.ts` schedules no save for `session.bar` (like `session.status`).
- `persistence.ts`: `parseUsage` and the `usage` key go; an old `state.json` with `usage` loads (unknown keys are ignored).

**Plan detection (`src/cli/claude-plan.ts`, new, Node)**
- `interface ClaudePlan { kind: 'subscription' | 'free' | 'api' | 'cloud'; name: string; extraUsage: boolean; source: 'config' | 'env' | 'guess' }`.
- `planFrom({env, claudeJson, settings, statusLine}): ClaudePlan` — pure:
  1. `env.CLAUDE_CODE_USE_BEDROCK|VERTEX|FOUNDRY` truthy → `{cloud, 'Bedrock'|'Vertex'|'Foundry'}`.
  2. `env.ANTHROPIC_API_KEY` non-empty, `settings.apiKeyHelper` or `claudeJson.primaryApiKey` a non-empty string → `{api, 'API'}` — unless the status line has `rate_limits` (only subscribers get them: the key was not approved and Claude uses the login), then go on.
  3. `claudeJson.oauthAccount.organizationType` a string:
     `claude_pro` → Pro; `claude_max` → Max; `claude_team` → Team; `claude_enterprise` → Enterprise; one containing `free` → Free (kind `free`); any other `claude_xyz`/`xyz` → `Xyz` (words split on `_`, capitalized). A `(\d+)x` in `organizationRateLimitTier` or `userRateLimitTier` appends ` 5x`/` 20x`. `extraUsage = oauthAccount.hasExtraUsageEnabled === true`. kind `subscription` (`free` for Free).
  4. Otherwise guess from the status line: `rate_limits` an object → `{subscription, 'Subscription', guess}`; else `{api, 'API', guess}`.
- `readClaudePlan(env, statusLine)`: config folder = `env.CLAUDE_CONFIG_DIR` or `~/.claude` (`HOME`/`USERPROFILE` from env); `.claude.json` = `<CLAUDE_CONFIG_DIR>/.claude.json` when the variable is set, else `<home>/.claude.json`; `settings.json` in the config folder. Unreadable or non-JSON files count as absent (the heuristics take over); never throws.

**Bar template (`src/core/bar-template.ts`, no Node APIs; `src/cli/bar-default.txt`; `src/cli/bar-template-file.ts`)**
- Format (no code: nothing in it can run). Lines `<kind>: <line>`; `#` comments and blank lines ignored; kinds `subscription`, `extra`, `api`, `cloud`, `free`. The line for a plan: `extra` when `plan.extraUsage` (else `subscription`), `cloud` (else `api`), `free` (else `subscription`); no line for it → `{plan}`. An unknown kind or a line without `:` → a red item naming the line (`bar.txt:3: unknown plan kind "x"`), the rest still drawn.
- Line rules: the spaces right after `kind:` are not part of the line; an empty line for a kind (`api:`) means no bar for that plan; a second line for a kind already given → a red item (`bar.txt:7: second "subscription" line`) in front of the first line's items.
- Escapes: `{{` and `}}` in plain text are a literal `{` and `}`; inside `{"text"|color}`, `\"` is `"` and `\\` is `\`.
- In a line: plain text is a `text` item, spaces kept; `│` is a `separator`; `{name}` / `{name|color}` is a block; `{"text"|color}` is coloured text. Blocks:
  - `{plan}` → `plan.name`;
  - `{5h}` = `{5h.meter}` + ` ` + `{5h.reset}`; `{5h.meter}` → meter of the part left (`1 − used_percentage/100`), width 6, coloured by level (red ≤ 0.10 left, yellow ≤ 0.25, else default) unless `|color` is given, tooltip `5-hour limit: 58% left, resets Tue 18:40` (local time); `{5h.left}` → `58%`; `{5h.used}` → `42%`; `{5h.reset}` → countdown to `resets_at`; source `rate_limits.five_hour`;
  - `{week…}` the same from `rate_limits.seven_day` (`Weekly limit: …`);
  - `{cost}` → `$1.84` from `cost.total_cost_usd` (2 decimals), tooltip `Estimated cost of this Claude session at API prices; not your bill`;
  - `{model}` → `model.display_name`;
  - `{context}` → meter of `context_window.remaining_percentage/100`, coloured by level, tooltip `Context: 63% left`; `{context.left}` → `63%`.
  - Unknown name or colour, an unclosed `{` → red text item `{name?}` with a tooltip saying what is wrong.
- Empty blocks: the line is split at `│` into parts; a part that holds blocks and whose blocks all have no data is dropped with its text and one neighbouring separator (so `5h {5h}` vanishes without limits and `Free` stays alone); a part without blocks always stays.
- `renderBarTemplate(text, data, now): BarItem[]` (pure; unit-tested). `bar-default.txt` is the default from the specification with comments listing every block and colour (users and Claude edit it); bundled with `?raw`.
- `bar-template-file.ts` (Node): `readBarTemplate(dataDir)` → `<dataDir>/bar.txt` if it exists (at most 64 KB; unreadable → a red item `bar.txt: <message>`), else the default; `customizeBar(dataDir)` writes the default to `<dataDir>/bar.txt` unless it exists (`atomicWrite`, mode 0644) → `{path, created}`.

**CLI (`src/cli/main.ts`)** — noun `bar`:
- `bar report` (no args): `MINDAL_SESSION_ID` empty → does nothing (exit 0, `{reported:false}`); not JSON → usage error; nested claude (`hookShouldReport` false) → nothing; else plan → template → `session.setBar`. Silent like the hooks.
- `bar show <session>`: text = `barText(items, now)` or `(empty)`; `--json` = the items.
- `bar set <session> --items <json>`: `--items` must parse as JSON (usage error otherwise, checked before connecting); prints nothing, `--json` the session.
- `bar clear <session>` = `setBar []`.
- `bar customize`: no connection needed; prints `Bar template: <path>` (+ `(created from the default)` / `(already there, unchanged)`); `--json` `{path, created}`.
- `status set … idle --hook` (the SessionEnd hook) also sends `session.setBar []` for the session (same nested-claude check, so a nested `claude -p` never clears the outer Claude's line), so a Claude that ends clears its line without a new hook entry in users' settings. It reads the hook's JSON from stdin — only when stdin is not a TTY, for at most 500 ms; empty, late or invalid input counts as no reason, so the bar is cleared and a hand-run `status set idle --hook` never hangs — and keeps the items when `reason` is `clear` (`/clear` fires SessionEnd too, and the line would vanish until the next status line run).
- `usage show` / `usage report` are removed.

**`setup claude` (`src/cli/setup-claude.ts`)**
- `statusLineCommand(shim)` = `{ [ -z "$MINDAL_SESSION_ID" ] || '<shim>' bar report; } >/dev/null 2>&1; exit 0`; `MINDAL_STATUS_LINE` recognizes it, the older `bar report` without the guard and PR #1's `usage report` (both rewritten to the new one). The kept-own-status-line note prints a command to paste as the status line that keeps the user's own output and feeds Mindal, with the shim's full path: `input=$(cat); { [ -z "$MINDAL_SESSION_ID" ] || printf '%s' "$input" | '<shim>' bar report; } >/dev/null 2>&1; printf '%s' "$input" | { <the user's own command, filled in>⏎}` (`MINDAL_SESSION_ID` is inherited; nothing to pass; the braces keep a command with `;` or `&&` getting the JSON whole). Messages say "session bar" instead of "usage bar".

**Window**
- `src/preload/messages.ts`: `WindowState` loses `usage`; `bridge.ts` `app.state` loses it.
- `src/renderer/session-bar.ts` (new, replaces `usage-bar.ts`): `SessionBar(container)`, `show(items: BarItem[])`. Renders each item as a `span` (`data-color`, `title`), separator `│` dim, meter text in the terminal's font family, countdown text from `formatRemaining`. Hidden (`hidden` attribute, no height) when the list is empty. A 1-second interval runs only while a countdown is shown; re-renders skip when nothing changed. `text()` for E2E (`mindalDebug.bar()`).
- `index.html`: `<footer id="session-bar">` under `#terminal-area` in `#main-column` (PR #1's wrapper). The terminal area's `ResizeObserver` refits xterm.js when the bar appears or goes.
- `main.ts`: `state.onChange` → `sessionBar.show(state.session(state.selected)?.bar ?? [])` (selection and `session.bar` both arrive through `AppState`, whose default branch stores the session); the `usage.updated` routing goes.
- `styles.css`: `#session-bar`: one line, left-aligned, `padding: 3px 12px`, `font-size: 11px`, `white-space: nowrap; overflow: hidden; text-overflow: ellipsis`, top border; colours: default `#d4d4d4`, dim `var(--text-dim)`, green, yellow `var(--blocked)`, red `var(--error)`, blue. The error bar keeps clear of the line only while it is shown: `SessionBar` toggles `body.has-session-bar`, and `body.has-session-bar .error-bar { bottom: calc(16px + var(--session-bar-height)) }` (16 px otherwise, as on `mindal-v1`; `--session-bar-height` is the line's own height, 22 px).

**Skill (`src/cli/skill.md`)**: a "Session bar" section: what the line is, `mindal bar set/show/clear/customize`, the item format (unknown keys dropped, limits), the template (the kinds and which plan uses which, every block with an example, colours, how empty blocks vanish), that an edit shows at the next status line run (after Claude's next message), that deleting `bar.txt` brings back the default, that a block with a new kind of data needs a Mindal update, the recipe for a status line of the user's own, and three examples of edits to `bar.txt` (add the model name, the context left, always show the cost).

**Docs**: `README.md` (the `bar` commands in the CLI table; in the Claude Code section, the status line `setup claude` installs, what happens to a status line of the user's own, the session bar), `ARCHITECTURE.md` (Model field, event, method, CLI table, component rows, data flow), `AGENTS.md` (source layout: `bar.ts`, `bar-template.ts`, `claude-plan.ts`, `bar-template-file.ts`, `bar-default.txt`, `session-bar.ts`), the plan's decisions (PR #1's three usage decisions replaced by this file's).

### Tests
- Isolation: every test that runs `bar report` or `status set … --hook` (integration and E2E) passes `CLAUDE_CONFIG_DIR` = a temp folder holding the test's `.claude.json`, `HOME` and `USERPROFILE` = a temp folder, `ANTHROPIC_API_KEY: ''` (and no `CLAUDE_CODE_USE_*`) unless the test is about them, and `MINDAL_APP_PID` = the test's PID (as the hook tests do). A shared helper in `tests/test-env.ts` (`claudeEnv(tempRoot, extra)`) builds it, so the developer's real Claude setup is never read.
- Unit: `bar.ts` (parse/normalize/reject, `meterText`, `formatRemaining`, `barText`); `claude-plan.ts` (each rule, tiers, extra usage, unknown type, missing/garbled config, API key with `rate_limits`, cloud providers); `bar-template.ts` (default template for subscription / extra usage / API / cloud / free, each block, colours, level colours, empty parts dropped, unknown block / colour / kind / unclosed brace → red item, own text kept with its spaces); `bar-template-file.ts` (user template used, `customizeBar` creates once, too large / unreadable → red item); Model (`setBar`, no event when unchanged, cleared on exit, not exported); CLI (parsing of `bar` commands, `--items` errors); `setup-claude` (new command, old `usage report` rewritten); bridge (`app.state` without usage, `session.bar` reaches the window).
- Integration: `bar report` run as Claude Code runs the status line (`sh -c`, JSON on stdin, `MINDAL_SESSION_ID`, temp `CLAUDE_CONFIG_DIR` with a `.claude.json`) against run-core: the session's bar; `ANTHROPIC_API_KEY` → `API │ $…`; an edited `bar.txt` after `bar customize`; SessionEnd's `status set idle --hook` clears it; `bar set/show/clear` with and without `--json`.
- E2E (`tests/e2e/session-bar.spec.ts`, replaces `usage.spec.ts`): two sessions with different bars (`mindal bar report` with a subscription JSON and with an API key), switching switches the line, a session without a bar has no line and the terminal is taller, the countdown ticks, colours by level; screenshots.

### Project's user
- PROJECT_USER: a person who runs Claude Code in Mindal sessions and looks at the Mindal window; the agents that call `mindal bar …` and edit the bar script on request are users too
- USER_FACING: yes

## Tasks

### Task 1: Bar items in the Model and the protocol; PR #1's global usage removed (user-facing)
- [x] `src/core/types.ts`: `BarColor`, `BarItem` (text, meter, countdown, separator) and `Session.bar: BarItem[]`; event `session.bar` (data: the session) replaces `usage.updated`; `Usage`/`UsageWindow` and the `usage.updated` branch of `EventData` removed
- [x] `src/core/bar.ts` (no Node APIs): `parseBarItems` (validation, normalization, control characters stripped, caps, unknown keys dropped, `MindalError('invalid_params')` naming the item), `meterText`, `formatRemaining` (moved from `usage.ts`), `barItemText`, `barText`; `src/core/usage.ts` deleted
- [x] Model: `bar: []` at creation and at `load`; `setBar({session, workspace?, items})` emits `session.bar` only when the items changed; `setExited` clears a non-empty bar (event before `session.exited`); `SavedSession`/`exportState` leave `bar` out; `usage`, `getUsage`, `reportUsage`, `ModelState.usage` removed
- [x] Core: `session.setBar` in the dispatch; no save scheduled for `session.bar`; `usage.get`/`usage.report` removed; `api-server.ts`: the `usage.updated` exceptions in `waitForSession`/`inWorkspace` removed (`session.wait` ignores `session.bar`); `persistence.ts`: `parseUsage` and the `usage` key removed (an old `state.json` with `usage` still loads)
- [x] Window side of the removal: `WindowState.usage` and `app.state`'s `usage` removed (`messages.ts`, `bridge.ts`); `src/renderer/usage-bar.ts`, its CSS, the `#usage-bar` footer's wiring in `main.ts` and `mindalDebug.usage` removed (the `#main-column` wrapper stays for Task 6); `state.ts` stores `session.bar` sessions through its default branch
- [x] CLI: `usage show` and `usage report` removed with `formatUsage` and their tests
- [x] Unit tests: `tests/unit/bar.test.ts` (parse/normalize/reject, `meterText`, `formatRemaining`, `barText`); Model (`setBar`, no event when unchanged, cleared on exit, not exported, loaded sessions have `[]`); persistence (old `usage` key loads); bridge (`app.state` without usage, `session.bar` reaches the window); `tests/unit/usage.test.ts`, `tests/e2e/usage.spec.ts` and the usage parts of other tests removed or rewritten
- [x] `ARCHITECTURE.md` and `AGENTS.md`: the Model field, event, method, `bar.ts`; PR #1's usage parts removed
- [x] `npm run typecheck`, `npm test` and `npm run test:e2e` pass

### Task 2: `mindal bar set`, `show` and `clear` (user-facing)
- [x] `src/cli/main.ts`: noun `bar`: `bar set <session> --items <json>` (JSON parsed before connecting, usage error otherwise; prints nothing, `--json` the session), `bar show <session>` (text `barText(items, now)` or `(empty)`; `--json` the items), `bar clear <session>` (`session.setBar []`)
- [x] Unit tests (`tests/unit/cli.test.ts`): argument parsing and the `--items` errors
- [x] Integration tests (`tests/integration/cli.test.ts`): set / show / clear against run-core, with and without `--json`; invalid items → exit 2 with the item named
- [x] `ARCHITECTURE.md` CLI table and `README.md` CLI table: the three commands
- [x] `npm run typecheck` and `npm test` pass

### Task 3: Plan detection
- [x] `src/cli/claude-plan.ts`: `ClaudePlan {kind: subscription|free|api|cloud, name, extraUsage, source: config|env|guess}`; `planFrom({env, claudeJson, settings, statusLine})` (pure: cloud providers; API key or `apiKeyHelper` unless `rate_limits` is present; `oauthAccount.organizationType` → Pro / Max / Team / Enterprise / Free / `Xyz`, `(\d+)x` from `organizationRateLimitTier`/`userRateLimitTier`, `hasExtraUsageEnabled`; the `rate_limits` guess)
- [x] `readClaudePlan(env, statusLine)`: config folder from `CLAUDE_CONFIG_DIR` or `~/.claude` (`HOME`/`USERPROFILE` of the env), `.claude.json` in `CLAUDE_CONFIG_DIR` when set else in the home, `settings.json` in the config folder; unreadable or non-JSON files count as absent; never throws
- [x] Unit tests (`tests/unit/claude-plan.test.ts`): each rule, tiers (5x, 20x), extra usage, an unknown type, missing / garbled / changed-format config, API key with and without `rate_limits`, `apiKeyHelper`, Bedrock / Vertex / Foundry, `CLAUDE_CONFIG_DIR` vs home — all with temp folders
- [x] `AGENTS.md` source layout: `claude-plan.ts`
- [x] `npm run typecheck` and `npm test` pass

### Task 4: The bar template
- [x] `src/core/bar-template.ts` (no Node APIs): `renderBarTemplate(text, data: {statusLine, plan}, now): BarItem[]` — kinds and the fallback per plan; text with its spaces; `│` separators; blocks `{plan}`, `{5h}`, `{5h.meter}`, `{5h.left}`, `{5h.used}`, `{5h.reset}`, the same for `week`, `{cost}`, `{model}`, `{context}`, `{context.left}`; `|color` on blocks and on `{"text"|color}`; level colours of meters (red ≤ 0.10 left, yellow ≤ 0.25); tooltips (limits with % left and local reset time, cost estimate, context); parts whose blocks all have no data dropped with one neighbouring separator; unknown kind / block / colour, a line without `:`, an unclosed `{` → red items naming the problem; spaces after `kind:` trimmed; an empty kind line hides the bar for that plan; a second line for a kind → red item (the first line is used); escapes `{{` `}}` in text and `\"` `\\` in quoted text
- [x] `src/cli/bar-default.txt`: the default lines of the specification (subscription, extra, api, cloud, free) with comments listing every block and colour; imported with `?raw`
- [x] `src/cli/bar-template-file.ts` (Node): `readBarTemplate(dataDir)` (`<dataDir>/bar.txt` if it exists, at most 64 KB, unreadable → a red item; else the default) and `customizeBar(dataDir)` (writes the default unless the file exists, `atomicWrite`, mode 0644 → `{path, created}`)
- [x] Unit tests (`tests/unit/bar-template.test.ts`, `tests/unit/bar-template-file.test.ts`): the default template for subscription / extra usage / API / cloud / free (the specification's lines), each block, colours, level colours, empty parts dropped, own text kept, escapes, trimmed space after `kind:`, empty kind line → no items, duplicate kind → red item, every error → red item, the user's file used, `customizeBar` creates once and keeps an edited file, too large / unreadable file
- [x] `AGENTS.md` source layout: `bar-template.ts`, `bar-default.txt`, `bar-template-file.ts`
- [x] `npm run typecheck` and `npm test` pass

### Task 5: Claude Code feeds the bar: `bar report`, `bar customize`, SessionEnd, `setup claude` (user-facing)
- [x] `tests/test-env.ts`: `claudeEnv(tempRoot, extra)` — temp `CLAUDE_CONFIG_DIR` (with the test's `.claude.json`), temp `HOME`/`USERPROFILE`, `ANTHROPIC_API_KEY: ''`, no `CLAUDE_CODE_USE_*`, `MINDAL_APP_PID` = the test's PID; used by every test of `bar report` and `status set --hook`; `AGENTS.md`: the Test isolation rules and the `tests/test-env.ts` row name it
- [x] `bar report`: no `MINDAL_SESSION_ID` → exits at once (no connection, no output); stdin not JSON → usage error; nested claude (`hookShouldReport` false) → nothing; else `readClaudePlan` → `readBarTemplate` → `renderBarTemplate` → `parseBarItems` (a failure → red item) → `session.setBar` for `$MINDAL_SESSION_ID`; silent
- [x] `bar customize`: no connection; prints `Bar template: <path>` with `(created from the default)` or `(already there, unchanged)`; `--json` `{path, created}`
- [x] `status set <session> idle --hook` (the SessionEnd hook) also sends `session.setBar []` after the same nested-claude check; reads the hook JSON from stdin only when stdin is not a TTY, at most 500 ms; `reason: "clear"` keeps the bar; empty, late or invalid input clears it
- [x] `setup-claude.ts`: `statusLineCommand(shim)` = `{ [ -z "$MINDAL_SESSION_ID" ] || '<shim>' bar report; } >/dev/null 2>&1; exit 0`; `MINDAL_STATUS_LINE` recognizes it, the older `bar report` without the guard and PR #1's `usage report` (rewritten); the kept-own-status-line note prints `input=$(cat); { [ -z "$MINDAL_SESSION_ID" ] || printf '%s' "$input" | '<shim>' bar report; } >/dev/null 2>&1; printf '%s' "$input" | { <the user's command>⏎}` with the user's command filled in; messages say "session bar"
- [x] Unit tests: CLI parsing of `bar report` / `bar customize`; `setup-claude` (new command, `usage report` rewritten, the note with the user's command)
- [x] Integration tests (`tests/integration/claude-hooks.test.ts` or a new `bar-report.test.ts`), each with `claudeEnv()`: the status line command run as Claude Code runs it (`sh -c`, JSON on stdin) against run-core → the session's bar for a Max `.claude.json` with `rate_limits`; `ANTHROPIC_API_KEY` → `API │ $…`; a changed-format `.claude.json` still gives a name; no `MINDAL_SESSION_ID` → nothing; an edited `bar.txt` after `bar customize`, an unknown block → red item; SessionEnd hook clears, `reason: clear` keeps, a nested claude does not clear
- [x] `ARCHITECTURE.md` (data flow, CLI table, `setup claude`), `README.md` (CLI table: `bar report`, `bar customize`)
- [x] `npm run typecheck` and `npm test` pass

### Task 6: The session bar in the window (user-facing)
- [x] `src/renderer/session-bar.ts` (replaces `usage-bar.ts`): `SessionBar(container)`, `show(items)`: a `span` per item (`data-color`, `title`), text with `white-space: pre`, separator `│` dim, meter text, countdown from `formatRemaining` (ticks every second only while a countdown is shown; skips unchanged renders); hidden (no height) when empty; toggles `body.has-session-bar`; `text()` for E2E (`mindalDebug.bar()`)
- [x] `index.html`: `<footer id="session-bar">` under `#terminal-area` in `#main-column`; `main.ts`: `state.onChange` → `sessionBar.show(state.session(state.selected)?.bar ?? [])`
- [x] `styles.css`: one line, left-aligned, `padding: 3px 12px`, `font-size: 11px`, nowrap with ellipsis, top border, the terminal's font family for meters; colours default `#d4d4d4`, dim, green, yellow `var(--blocked)`, red `var(--error)`, blue; `.error-bar` back to `bottom: 16px`, `body.has-session-bar .error-bar { bottom: calc(16px + var(--session-bar-height)) }`
- [x] The terminal refits when the line appears or goes (the terminal area's `ResizeObserver`)
- [x] E2E `tests/e2e/session-bar.spec.ts` (with `claudeEnv()`-style isolation for `mindal()`): two sessions fed by `mindal bar report` (a Max `.claude.json` with `rate_limits`; an API key with a cost) show different lines and switching switches the line; a session without a bar has no line and its terminal has more rows; the countdown ticks; meters are drawn with `▰▱` and coloured yellow / red by the part left; the line disappears after `status set idle --hook`; screenshots in `test-results/screenshots/`
- [x] `ARCHITECTURE.md` renderer row, `AGENTS.md` source layout: `session-bar.ts`
- [x] `npm run typecheck`, `npm test` and `npm run test:e2e` pass; look at the screenshots

### Task 7: Skill, README and decisions (user-facing)
- [x] `src/cli/skill.md`: a "Session bar" section: what the line is; `mindal bar set/show/clear/customize`; the item format (fields, colours, back-to-back drawing, unknown keys dropped, limits); the template (kinds and which plan uses which, every block with an example, colours, how empty parts vanish, an empty kind line hides the bar, one line per kind, escapes `{{` `}}` and `\"`); an edit shows after Claude's next message; deleting `bar.txt` brings back the default; a block with a new kind of data needs a Mindal update; the recipe for a status line of the user's own; three examples (add the model name, the context left, always show the cost)
- [x] `README.md` Claude Code section: the status line `setup claude` installs, what happens to a status line of the user's own, the session bar and `bar customize`
- [x] `docs/plans/2026-12-07-mindal-v1.md`: PR #1's three usage decisions replaced by one line pointing to `docs/plans/2026-12-08-session-bar.md` (this plan, committed with its `## Decisions`); `AGENTS.md`'s list of plans links it
- [x] `ARCHITECTURE.md` / `AGENTS.md` checked against the final code
- [x] `npm run typecheck` and `npm test` pass

## Decisions

- `rate_limits` in the status line JSON means a subscription even when `ANTHROPIC_API_KEY` or `apiKeyHelper` is set: Claude Code only reports limits for claude.ai subscribers, so the key was not approved and Claude uses the login. Proposed by: architect. Why: many users keep `ANTHROPIC_API_KEY` in their shell for other tools; they would see `API │ $x` instead of their limits. `ANTHROPIC_API_KEY` without `rate_limits` still gives `API`.
- The SessionEnd hook (`status set idle --hook`) also clears the bar, through the same nested-claude guard, and keeps it when the hook's `reason` is `clear`; it reads the hook JSON only when stdin is not a TTY, for at most 500 ms. Proposed by: architect, user agent. Why: `/clear` fires SessionEnd too; a nested `claude -p` must not clear the outer Claude's line; a hand-run `status set idle --hook` must not hang. No new hook entry, so existing users' settings keep working.
- The bar's content comes from a template (`bar.txt`: lines per plan kind, text and `{blocks}` with `|colour`), not a JavaScript script. Proposed by: user. Why: a script would be a place to put code that runs after every Claude answer in every session (an agent misled by a prompt injection could plant it); a template has no code, and blocks can still be moved, removed, added and mixed with any text. A block with a new kind of data needs a Mindal update.
- The template is filled in the `mindal bar report` CLI process; its result is checked with the Model's `parseBarItems` there, and template errors become red items. Proposed by: architect. Why: an invalid result must show the error, not leave stale items.
- Bar item text and tooltips lose C0/C1 control characters; at most 32 items, text ≤ 200 and tooltips ≤ 500 characters; unknown keys are dropped. Proposed by: architect, user agent. Why: `bar show` prints text raw (the v1 rule on names); dropping unknown keys keeps a newer program working on an older Mindal. Changed by [`2026-12-09-session-bar-polish.md`](2026-12-09-session-bar-polish.md): at most 64 items.
- The kept-own-status-line note and the skill give a paste-ready command that feeds Mindal and keeps the user's own output, with the shim's full path. Proposed by: user agent. Why: `mindal` may not be on PATH, and `MINDAL_SESSION_ID` is inherited, nothing to pass.
- `README.md` is updated with the `bar` commands and the status line `setup claude` installs. Proposed by: user agent. Why: users learn the commands and what setup changes from the README.
- The default template gives each meter a tooltip with the percentage left and the local reset time. Proposed by: user agent. Why: the line shows no numbers; the spec lets items carry tooltips. Changed by [`2026-12-09-session-bar-polish.md`](2026-12-09-session-bar-polish.md): the line shows the percentage and the reset time by the clock, meters show the part used by default (`meters: used | left` in `bar.txt`), and the tooltip names what the meter shows.
- Tests of `bar report` and `status set --hook` run with a temp `CLAUDE_CONFIG_DIR`, temp `HOME`/`USERPROFILE`, `ANTHROPIC_API_KEY: ''` and `MINDAL_APP_PID` = the test's PID (`claudeEnv()` in `tests/test-env.ts`). Proposed by: architect. Why: `sanitizedEnv()` keeps the real `HOME` and `ANTHROPIC_API_KEY`, so the plan would come from the developer's real Claude setup (AGENTS.md's isolation rules).
- Template line rules: spaces after `kind:` are trimmed; an empty kind line hides the bar for that plan; a second line for a kind is a red item and the first is used; `{{`/`}}` are literal braces in text and `\"`/`\\` escape inside `{"text"|color}`. Proposed by: user agent. Why: an edit that appends a second line must not fail silently, and the syntax needs a way to write its own special characters.
- Task 1 is marked user-facing and runs E2E; the plan is committed as `docs/plans/2026-12-08-session-bar.md`, linked from AGENTS.md, and the v1 plan points to it. Proposed by: architect. Why: Task 1 removes the usage panel and adds `bar` to session JSON; the decisions must live in the repository.
- `mindal bar show` reads the session through a new protocol method `session.get {session, workspace?}` → the session (the Model's `resolveSession`), not through `session.list`. Proposed by: implementer. Why: the CLI then finds a session by ID or by name with `--workspace` with the same rules and errors (`not_found`, `ambiguous`) as every other session command, instead of repeating them over a list.
- `bar set --items` is only checked to be a JSON array before connecting; the items themselves are checked by Mindal (`parseBarItems`), whose `invalid_params` names the item and exits 2. Proposed by: implementer. Why: one place decides what an item may be, and a CLI from a newer Mindal is not stricter than the Mindal it talks to.
- Not done: control characters in bar text are removed, not replaced by a space (`"b\nc"` becomes `"bc"`). Proposed by: user agent. Why: beyond the task.
- Plan detection counts a non-empty `ANTHROPIC_AUTH_TOKEN` (a gateway's bearer token) as API, like `ANTHROPIC_API_KEY`, and takes `CLAUDE_CODE_USE_BEDROCK`/`_VERTEX`/`_FOUNDRY` as set only for `1`, `true`, `yes` or `on`. Proposed by: review. Why: that is how Claude Code reads them; otherwise a stale `oauthAccount` or an odd flag value names the wrong plan.
- The home folder for `.claude.json` and `~/.claude` follows `os.homedir()`'s rule (`USERPROFILE` on Windows, `HOME` elsewhere), in one helper (`claudeHome`, `claudeConfigDir` in `setup-claude.ts`) that `setup claude` and plan detection share. Proposed by: review. Why: Claude Code finds its files with `os.homedir()`; Git Bash may set a different `HOME` on Windows, and two copies of the rule could drift apart.
- `readClaudePlan` reads `settings.json` and `.claude.json` only when the environment does not decide the plan, and parses `.claude.json` a second time when the first read does not parse. Proposed by: review. Why: `.claude.json` can be several MB and the status line runs after every answer; Claude Code rewrites it often, and a read in the middle of a write would make the bar flicker to the guess.
- Not done: `apiKeyHelper` is read only from the user's `settings.json` in the config folder, not from the project's `.claude/settings.json`, `settings.local.json` or managed settings; with it set only there, a stale `oauthAccount` gives a subscription name with empty limits. Proposed by: review. Why: reading every settings layer means following Claude Code's precedence rules (and the project folder Claude runs in) for a rare setup; `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and the user's `apiKeyHelper` cover the usual ones.
- `setup claude`'s note for a status line of the user's own only says it feeds the session bar when that command already runs `bar report` (e.g. the pasted recipe), and the recipe drops trailing spaces and `;` from the user's command. Proposed by: implementer. Why: otherwise every later run would suggest wrapping the recipe in itself, and `{ cmd;; }` does not parse.
- `bar report` reads `bar.txt` from the data folder of the shim `setup claude` wrote into `settings.json` (the Mindal that ran it last), not from the Mindal the session belongs to; ARCHITECTURE.md says so. Proposed by: review. Why: the shim sets `MINDAL_DATA_DIR` to its own folder, and one `settings.json` serves every Mindal on the machine; finding the session's Mindal would need a new environment variable for a rare setup (two instances with their own templates).
- Known limitation: nothing orders `bar report` runs against each other or against the SessionEnd hook's clear, so a slow older run can leave a stale bar, also after Claude ended (until the next report or the session's exit). Proposed by: review. Why: each run is a separate process started by Claude Code; an ordering key would need state shared between them for a race that needs a run slower than the next answer.
- `setup claude`'s recipe for a status line of the user's own ends the user's command with a newline before `}` (not `;`), dropping only trailing whitespace; the note prints it JSON-encoded (`"command": "…"`), and the message says sessions report their session bar only when Mindal's status line is installed or the kept one runs `bar report`. Proposed by: review. Why: a command ending in a `#` comment, `&` or `\;` must still parse; the raw text has `"$input"`, which pasted between JSON quotes breaks `settings.json`; a kept status line feeds nothing.
- The SessionEnd hook uses what came in on stdin when its 500 ms run out, not nothing. Proposed by: review. Why: a hook whose stdin stays open after the full JSON would otherwise lose `reason: "clear"`; cut JSON still clears the bar.
- `withBarErrors` puts a space on each side of the separators it adds (` │ `, as text items around the separator), also before the red `…` of a cut bar. Proposed by: user agent. Why: errors joined by a bare `│` read as one cramped run of text; the template's own separators get their spaces from the template text.
- The skill's session bar section is checked against the code by `tests/unit/skill-bar.test.ts`: its default template equals `bar-default.txt`, each block's example and each example edit renders as it says, its items parse, its error message is the Model's, and its recipe is `feedingStatusLineCommand`'s. Proposed by: implementer. Why: Claude agents edit `bar.txt` from the skill alone; a statement that drifts from the code would make them write lines that draw something else.
- The skill tells an agent to check an edit at once by piping a status line JSON of its own into `mindal bar report` and reading `bar show`. Proposed by: implementer. Why: otherwise the edit shows only after the agent's turn ends, too late for it to notice a red item; the hand-fed bar lasts only until Claude Code runs the status line again.
- The `SKILL.md` description `setup claude` writes also names the session bar and a request to change it. Proposed by: implementer. Why: a user asking Claude to change "the line under the terminal" may not say "Mindal", and the skill must load for the agent to know the template.
- The status line command and the recipe for a status line of the user's own run `bar report` behind the hooks' guard `[ -z "$MINDAL_SESSION_ID" ] ||`, in the foreground; the older forms without the guard are recognized and rewritten by `setup claude`. Proposed by: review. Why: Claude Code runs the status line after every message in every session on the machine, and outside Mindal the CLI (in a packaged app the Electron binary as Node) would start only to do nothing, and the user's own line would wait for it; a background `bar report` could outlive Claude Code's cancellation as an orphan, which is worse than the short wait inside Mindal.
- The error bar's offset above the session bar is `calc(16px + var(--session-bar-height))` (38 px), not a fixed `40px`. Proposed by: review. Why: the offset follows the line's own height, so a change to the height moves both. Changed by [`2026-12-09-session-bar-polish.md`](2026-12-09-session-bar-polish.md): the height is 28 px by default and comes from `bar.height` in `settings.yaml` (44 px offset by default).
- Not done: a subscriber with ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN in the environment sees `API` until Claude's first answer brings `rate_limits` (at start, after /clear, on resume). Proposed by: review. Why: whether Claude Code uses the key is not in any documented file; guessing from customApiKeyResponses could show the wrong plan.
- `setup claude` takes a status line for Mindal's only when the whole command is one Mindal writes (or an older form of it), and a status line of the user's own feeds the bar only when it runs this shim's `bar report`; a recipe pasted for another shim gets the note with the recipe for this shim, around the same own command. Proposed by: review. Why: a user's command that merely ends like Mindal's would be overwritten and its output lost; a recipe naming a moved shim leaves the bar empty while the note said it fed it.
- A non-empty `primaryApiKey` in `.claude.json` without `rate_limits` gives `API` (source `config`), before the `oauthAccount` rule. Proposed by: review. Why: Claude Code keeps an Anthropic Console login's key there; with a leftover `oauthAccount.organizationType` the bar would name a subscription plan and show no cost.
- What [`2026-12-09-session-bar-polish.md`](2026-12-09-session-bar-polish.md) changed: the default line shows the 5-hour and weekly limits as a 10-cell meter of the part used, the percentage and the reset time by the clock (`{5h.at}`, `{5h.percent}`; the countdown stays as `{5h.reset}`); countdowns show whole minutes (`2h 15m`, `0m`), no seconds; a limit whose reset passes shows an estimate (nothing used, the next reset a window's length later) until Claude's next answer, and a report without a window keeps the previous report's (`memo` of `session.setBar`, `session.getBar`); bar items take `from`/`until`, a countdown `repeat`, a new `time` item and hex colours; `bar.txt` takes `meters` and `meter width`; the bar has the sidebar's background, and its height, text size and colour are app settings in `<data folder>/settings.yaml` (`mindal settings`). Proposed by: user. Why: the line blended into the terminal, the countdown ticked every second, and the 5-hour part vanished after its reset; the decisions are recorded in that plan.
