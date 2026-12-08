# Session bar polish: clock times, minutes, reset estimates, meter settings, app settings

## Specification

### Goal
Finish the session bar: the reset shown as a clock time with the percentage, a calmer
countdown, limits that survive their reset, configurable meters, and a line that stands out from
the terminal.

### Requirements
- The default line shows, per limit, the meter, the percentage and the reset time by the clock:
  `Max 5x │ 5h ▰▰▰▱▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▱▱▱▱▱▱ 67% Fri 18:40`.
  - New template blocks `{5h.at}` / `{week.at}`: the reset time in the window's local time,
    24-hour. The 5h one is always `HH:MM` (no day, as Claude Code's `/usage`); the weekly one is
    `HH:MM` when the reset is today and `Ddd HH:MM` (`Fri 18:40`) otherwise. The window updates it
    at local midnight without a new report.
  - New blocks `{5h.percent}` / `{week.percent}`: the percentage the meter shows (used with
    `meters: used`, left with `meters: left`); `{5h.used}` / `{5h.left}` stay as they are.
  - `{5h}` / `{week}` become meter + percentage + clock time; the countdown stays available as
    `{5h.reset}` / `{week.reset}`.
- Countdowns show no seconds: `1d 4h`, `2h 15m`, `15m`, `0m` under a minute (every countdown,
  also those drawn through `mindal bar set`); the window updates them when the shown minute
  changes.
- A limit window (5h, week) whose reset time passes is not dropped: its meter shows nothing used,
  its percentage `0%` used (`100%` left), its clock time the next reset and its countdown starts
  again from the window's full length (5h, 7d), all anchored at the old reset time and rolling
  over again; the tooltip says it is an estimate until Claude's next answer. The next
  `mindal bar report` shows the real data. This also happens on its own in the window at the reset
  moment, without a new report.
- When a report has no data for a window that the session's previous report had, the line keeps
  that window: as it was until the old reset time, estimated as above after it.
- Colours of bar items may be hex as well as the six names: `{plan|#ff8800}`,
  `{"extra"|#888}` in `bar.txt`, and `"color": "#ff8800"` in `mindal bar set` items (`#rgb` or
  `#rrggbb`).
- Template settings (lines in `bar.txt`, next to the plan lines; the built-in default lists
  them with their defaults):
  - `meters: used | left` — what a meter and `{….percent}` show: the part used (grows; default)
    or the part left (shrinks). Applies to every meter (5h, week, context). Level colours keep the
    same thresholds: with `used`, yellow at 75 % used or more and red at 90 % or more; with
    `left`, yellow at 25 % left or less and red at 10 % or less.
  - `meter width: <1–20>` — cells per meter, default 10.
  A wrong setting shows as a red item, like other template mistakes; the rest is drawn.
  The settings apply to the template only: meters drawn with `mindal bar set` are unchanged.
- The bar stands out: the sidebar's background, 28px high, 12px text by default, the top border
  kept.
- App settings in YAML: `<data folder>/settings.yaml`, which Mindal creates at its first start
  with comments and the defaults:
  ```yaml
  # Mindal settings. Saved changes apply at once.
  bar:
    height: 28      # session bar height, 20–48 px
    font-size: 12   # session bar text, 9–20 px
    color: "#d4d4d4"  # session bar text colour, #rgb or #rrggbb
  ```
  `bar.color` is the colour of the bar's text without a colour of its own (and of `default`);
  `dim`, the separators and the level colours keep theirs.
  - The window applies a saved change at once. A wrong value, an unknown key or broken YAML shows
    a message at the bottom of the window naming the problem; a wrong value gives that setting's
    default.
  - `mindal settings` prints the file's path and the values in use (`--json` too);
    `mindal settings set <key> <value>` (e.g. `bar.height 30`) changes one value, keeping the
    file's comments, and refuses an unknown key or a wrong value.
  - The skill tells Claude where the file is and what can be changed.
- The skill (`mindal skill show`), the README, the CLI help and the default template's comments
  describe the new blocks, the template settings and the app settings.

### Out of scope
- Other colour thresholds.
- Sharing limits between sessions of the same account.
- A 12-hour clock or localized day names.

### Acceptance criteria
- The default template for a Max plan draws `Max 5x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week
  ▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40` (10-cell meters growing with use); a 5h reset after midnight still
  shows `HH:MM` only; a weekly reset today shows `HH:MM` only.
- `formatRemaining` gives `2h 15m`, `15m`, `0m`, `1d 4h`; `{5h.reset}` draws a countdown in
  minutes.
- A 5h window with `resets_at` in the past (or passing while shown) shows an empty meter,
  `0%`, the next reset time (old reset + 5h) and, with `{5h.reset}`, a countdown of `5h 0m` at the
  reset moment; a report without `five_hour` after one with it keeps the 5h part.
- `{plan|#ff8800}` in `bar.txt` and a `bar set` item with `"color": "#ff8800"` draw in that
  colour; `{plan|#zz}` shows a red item.
- `meters: left` and `meter width: 6` in `bar.txt` change the meters and the percentage; a bad
  value shows a red item.
- The bar has the sidebar's background and is taller than before (E2E screenshot).
- A new data folder gets `settings.yaml` with the defaults and comments; `mindal settings set
  bar.height 40`, `bar.font-size 16` and `bar.color '#ffffff'` change the open window's bar at once (E2E), keep the
  comments, and `bar.height 100` is refused; a hand edit with a wrong value shows a message in the
  window and the default is used.
- Unit, integration and E2E tests cover the above; typecheck and existing tests pass;
  ARCHITECTURE.md, AGENTS.md, README, the skill and the plan's decisions are updated.

## Architecture

### Overview
Five changes to the session bar of `docs/plans/2026-12-08-session-bar.md`:

0. **Clock time and percentage.** A new public item type `time` (a Unix time the window draws in
   its local time, 24-hour, with the weekday only when it is not today, or never); new template
   blocks `{5h.at}`/`{week.at}` (time items; 5h never shows a day) and `{5h.percent}`/
   `{week.percent}` (the meter's part as text); `{5h}`/`{week}` become meter + percentage + time.
1. **Minutes only.** `formatRemaining` drops seconds; the window's countdowns change once a minute.
2. **Limits survive their reset.** Bar items gain two public, optional fields that let the
   window change the line at a given time without a new report: `from` / `until` (Unix seconds:
   an item is shown only while `from ≤ now < until`) on every drawn item, and `repeat` (seconds)
   on a countdown (once `to` passes it counts to the next `to + k·repeat`). The template fills a
   limit window with a "now" pair (until the reset) and an "estimate" pair (from the reset): an
   empty meter and a countdown from the window's length that repeats. `bar report` also remembers
   the session's last limit windows in the Model (`memo` of `session.setBar`, read back with a new
   `session.getBar`), so a report without a window keeps it, estimated.
3. **Template settings.** `bar.txt` takes `meters: used | left` and `meter width: <1–20>` lines;
   the template renders meters and their colours accordingly (defaults `used`, 10).
4. **Looks.** The bar's CSS: sidebar background; its height and font size from the app settings.
5. **App settings.** `<dataDir>/settings.yaml` (the `yaml` package): created with comments at
   the first start, watched by the core, delivered to the window as an event; `mindal settings`
   reads and edits the file directly (no running app needed).

```
Claude Code ── status line JSON ──▶ mindal bar report
    prev   = session.getBar {session} → memo.limits            (last windows, may be absent)
    limits = statusLine.rate_limits windows, a missing one taken from prev
    items  = renderBarTemplate(template, {statusLine, plan, limits}, now)
    ──▶ session.setBar {session, items, memo: {limits}}  ──▶ Model (bar + memo) ──▶ window
Window (SessionBar): draws the items visible now; at the next boundary (a countdown's minute,
an item's from/until) it redraws; no report needed for the reset.
```

### Components

**`src/core/types.ts`** — `BarItem` (public: `mindal bar set` and the API):
- `BarColor` = one of the six names or a hex colour `#rgb` / `#rrggbb` (a string type with a
  checker `isBarColor`; stored lower-case);
- every drawn item (`text`, `meter`, `countdown`) gains `from?: number`, `until?: number` (Unix
  seconds; shown while `from ≤ now < until`; missing = no bound);
- `countdown` gains `repeat?: number` (seconds, ≥ 60): after `to`, it counts to the next
  `to + k·repeat` and never shows `done`.
- new `{type: 'time', at: number /* Unix seconds */, day?: 'auto' | 'never', repeat?: number,
  color?, title?, from?, until?}`: `at` in local time as `HH:MM`, prefixed with the weekday
  (`Fri 18:40`) when `day` is `auto` (default) and `at` is not today; `repeat` as for a countdown
  (after `at`, the next `at + k·repeat`).
- Doc comment: countdowns show the time left in whole minutes.

**`src/core/bar.ts`**
- `parseBarItems`: `color` a name or a hex colour (else `invalid_params` naming both forms); `from`, `until`, `repeat` finite numbers; `repeat` rounded, clamped to
  60–31 536 000 (one year); `from ≥ until` is accepted (the item never shows).
- `formatRemaining(seconds)`: `1d 4h`, `2h 15m`, `15m`, `0m` (floored minutes).
- `itemVisible(item, now)`; `countdownTarget(item, now)` (the `to` in effect with `repeat`);
  `barItemText` uses it.
- `timeText(at, day, now)`: local `HH:MM` / `Ddd HH:MM` (`Date`, works in the renderer and in
  Node: `mindal bar show` prints the CLI's local time).
- `barText(items, now)`: only visible items (so `mindal bar show` prints what the window shows).
- `nextBarChange(items, now): number | undefined` — the earliest Unix time after `now` when the
  line's text changes: a visible countdown's next whole minute left (or its `to`), a visible
  `time` item's repeat target passing, the next local midnight while a visible `time` item has
  `day: 'auto'`, an item's `from` / `until`. Undefined when nothing will change.
- `MAX_BAR_ITEMS` 32 → 64: the reset pairs double a limit part's items, and a customized
  `bar.txt` that fits today must still fit.
- `DEFAULT_METER_WIDTH` stays 6 (the public default of `mindal bar set` meters); the template
  always writes `width` (its `meter width` setting, default 10).

**`src/core/bar-template.ts`**
- `BarTemplateData` gains `limits?: BarLimits` — `{fiveHour?: {used?, resetsAt?}, sevenDay?: …}`
  in the shape `limitWindow` already builds; when given, it is used instead of reading
  `rate_limits` from the status line. Exported helper `statusLineLimits(statusLine)` reads them.
- Settings: `parseTemplate` recognizes the keys `meters` (`used` | `left`) and `meter width`
  (an integer 1–20) before the plan-kind check; a wrong value, or a second line of a setting, is a red
  item shown whatever the plan (like an unknown kind); defaults `used` and 10.
- `parseColor` accepts the names and hex colours; the error hint names both forms.
- Blocks: `{5h.at}` → `time` item `{at: resetsAt, day: 'never'}`; `{week.at}` → `{at: resetsAt,
  day: 'auto'}`; `{5h.percent}` → text `42%` (used) or `58%` (left) by `meters`; `{5h}` = meter +
  ` ` + percent + ` ` + at (parts without data left out, as today). Same for `week`.
  `{5h.reset}` stays the countdown, `{5h.used}`/`{5h.left}` unchanged.
- Meters: value = part used (`meters: used`) or part left (`left`), width from the setting; the
  level colour is computed from the part used (yellow ≥ 75 % used, red ≥ 90 % — the same as today's
  ≤ 25 % / ≤ 10 % left); the tooltip names what the meter shows (`42% used` or `58% left`) and the
  reset time. The context meter follows the same setting.
- A limit window with `resetsAt` (window lengths: 5h = 18 000 s, week = 604 800 s):
  - reset still ahead: each part is a pair — the real one with `until: resetsAt`, and the
    estimate with `from: resetsAt`: meter of 0 used, `{…used}` `0%`, `{…left}` `100%`, countdown
    `{to: resetsAt + length, repeat: length}`, time `{at: resetsAt + length, repeat: length}`,
    percent `0%` / `100%`, level colour none, tooltip
    `5-hour limit: reset at Tue 18:40; next reset estimated at Tue 23:40 until Claude's next answer`
    (with the reset passed, the latest reset of the chain and the next one);
  - reset already passed at report time: only the estimate, without `from`; its countdown is
    anchored at the old reset: `to` = old reset + n·length, the smallest n that puts it after
    `now` (`5h 0m` exactly at the reset moment, `4h 50m` ten minutes later).
  - A level colour is dropped in the estimate; a colour the user gave with `|colour` is kept.
  - without `resetsAt`: as today (no estimate possible).
- `mergeText` merges neighbouring text items only when colour, tooltip, `from` and `until` are
  all equal.
- `{5h}`/`{week}` are meter + percent + time, each a pair: the line keeps its shape through the
  reset.

**`src/core/model.ts`, `src/core/core.ts`** (API)
- `setBar {session, workspace?, items, memo?}`: `memo` any JSON value of at most 4 KB
  serialized (else `invalid_params`), kept with the session, not in the `Session` wire shape, not
  persisted, not in events; cleared whenever the bar is cleared (`items: []`, exit) and replaced
  (or removed when absent) on every `setBar`.
- New `session.getBar {session, workspace?}` → `{items, memo}` (`memo` null when none).

**`src/cli/main.ts`** — `bar report`: `session.getBar` first; windows missing from the status
line taken from `memo.limits` (old used % and reset time: shown as they were until that reset,
estimated after it; the memo is read back through the same checks as the status line's windows,
anything else in it is ignored). The plan (and so the template line) is picked only from this
report: its own `rate_limits`, the env and `.claude.json`; the memo's windows only fill the
limit blocks of the line already picked (a session switched to an API key shows `API │ $…`); renders with `limits`; `session.setBar` with
`memo: {limits}`. `reportedBarItems(env, cwd, statusLine, now, previousLimits?)`.
`bar set` help and `bar show` unchanged in shape (`show` prints visible items).

**`src/cli/bar-default.txt`** — comments for the two settings, the new blocks and the estimate
after a reset; lines `meters: used` and `meter width: 10` before the plan lines; `{5h}`
description updated (`▰▰▰▱▱▱▱▱▱▱ 42% 18:40`); plan lines unchanged (they use `{5h}`/`{week}`).

**`src/renderer/session-bar.ts`** — a named colour stays `data-color`, a hex colour is the span's
`style.color`; builds a span per item as now (`time` items as
`bar-time` spans, rewritten like countdowns), sets `hidden` on spans not
visible at `now`; one timer to `nextBarChange(items, now)` (+10 ms, the delay capped at one
hour: `setTimeout` fires at once past 2^31−1 ms) that rewrites countdown texts and visibility and
arms the next; none when undefined. `text()` (`mindalDebug.bar()`) joins the text of the
spans not hidden, so it reports what is drawn. The line is hidden while `barShown(items, now)`
is false (no item but separators shown), as for an empty bar; `bar show` prints `(empty)` then.
`at`, `to`, `from` and `until` beyond ±8.64e12 (outside a `Date`) fail with `invalid_params`.

**`src/core/settings.ts`** (new; host-free, plain Node; the `yaml` package, a new runtime
dependency: in `dependencies`, pinned, because main `require`s it at run time and a packaged app
without it fails at start; checked with `npm run dist && npm run test:packaged`)
- `SETTINGS`: the table of settings — key (`bar.height`, `bar.font-size`, `bar.color`),
  default (28, 12, `#d4d4d4`), check (integer 20–48, integer 9–20, a hex colour `#rgb` or
  `#rrggbb`), comment. One place: the default file, the checks, `mindal
  settings` and the skill's table follow it.
- `AppSettings` type `{bar: {height: number, 'font-size': number, color: string}}` (in `types.ts`, the renderer
  imports it); `SettingsState {values: AppSettings, errors: string[]}`.
- `parseSettings(text): SettingsState` — YAML parse errors, an unknown key, a non-integer or
  out-of-range value each give an error naming the key and the allowed range (`settings.yaml:
  bar.height must be a whole number from 20 to 48; 28 is used`); the setting takes its default;
  an empty file is all defaults.
- `DEFAULT_SETTINGS_TEXT` (built from `SETTINGS`, the comment block of the spec),
  `settingsPath(dataDir)`, `readSettings(dataDir)` (missing file → defaults, no error),
  `ensureSettingsFile(dataDir)` (writes the default with `atomicWrite` when absent),
  `setSettingInText(text, key, value): string` (a `yaml` Document `setIn`, comments kept; throws
  `MindalError('invalid_params')` for an unknown key or a wrong value, and, without writing
  anything, for a document with YAML errors or whose `bar` (or root) is not a map: the message
  names the file and the YAML problem).

**`src/core/core.ts`** — `startCore` calls `ensureSettingsFile` and `readSettings`; watches the
data folder (`fs.watch` on the folder, filtered to `settings.yaml`, debounced ~100 ms, because
atomic writes rename) and re-reads on change; `core.settings()` gives the current
`SettingsState`; a change emits the new event `settings.changed` `{values, errors}` (added to
`EVENTS`, so `events.subscribe` gets it too). The watcher closes on shutdown. run-core does the
same.

**`src/main/bridge.ts` / preload / `src/renderer/main.ts`** — the window's initial state carries
the `SettingsState`; `settings.changed` reaches the renderer like other events. The renderer sets
`--session-bar-height`, `--session-bar-font-size` and `--session-bar-color` on `:root` (meters at font size + 2) and the
terminal refits to the new space (the existing resize path); errors go to the existing error
message at the bottom of the window (`showError`, which hides it after 5 s): at start when the
initial state has errors, and on every `settings.changed` with errors.

**`src/cli/main.ts`** — `settings` (`mindal settings`: path, each setting `key: value` with its
default and range, errors; `--json` `{path, values, errors}`) and `settings set <key> <value>`
(reads the file or the default text, `setSettingInText`, `atomicWrite`; an unknown key or a wrong
value is a usage error before anything is written; a file that does not parse is refused with the
YAML error and its line, "settings.yaml was not changed", and left as it is; a file that parses is
edited with its unknown keys and comments kept). Both work on the data folder's file without
connecting to the app; the running app picks the change up through its watcher. Entries in
ARCHITECTURE.md's CLI table.

**`src/renderer/styles.css`** — `--session-bar-height: 28px`, `--session-bar-font-size: 12px`,
`--session-bar-color: #d4d4d4` (the defaults until the settings arrive; the colour is the bar's
text and `[data-color='default']`); `#session-bar` background `var(--sidebar-bg)`,
font size from the variable, text centred vertically; meters at the font size + 2; top border
kept; the error message keeps above the bar (it already uses the height variable).

**Docs** — the skill gets a "Settings" section (the file, `mindal settings`, `settings set`,
the table of keys; on a refused `settings set` for broken YAML, show the error to the person
instead of rewriting the file); the skill's Settings and bar template sections, and the README,
each say where what lives: "Bar height and text size: `mindal settings` (`settings.yaml`);
meters and blocks: the bar template (`bar.txt`)"; AGENTS.md (source layout: `settings.ts`; test isolation: the temp data folder
holds `settings.yaml`) and ARCHITECTURE.md (settings, event, CLI). Every place that describes the old behaviour (6-cell examples, "part left",
"yellow at 25 % left", "every second", `15m 30s`, `45s`) is rewritten: `README.md`,
`src/cli/skill.md` (settings, `from`/`until`/`repeat`, minutes; thresholds stated per mode:
`used` — yellow at 75 % used or more, red at 90 % or more; `left` — yellow at 25 % left or less,
red at 10 % or less; `{context}` follows `meters`, `{context.left}` stays the part left), the
`bar set` help in `src/cli/main.ts` (new item fields; its meters keep their own width, default
6, and value: the template settings apply to the template only), `ARCHITECTURE.md` (item fields,
`session.getBar`, `memo`, settings), the bar plan's decisions, this plan. `mindal bar show` prints
what the window shows at that moment (the estimate after a reset); `--json` prints all the items,
hidden ones too: the skill and `bar show --help` say so and that the shown ones are those with
`from ≤ now < until`. The skill's and the help's item limit come from `MAX_BAR_ITEMS` (64).

### Tests
- Unit: `timeText` (today, tomorrow, `never`, midnight in a fixed `TZ`), `time` items' repeat;
  `formatRemaining`; `parseBarItems` (`from`/`until`/`repeat`); `itemVisible`,
  `countdownTarget`, `nextBarChange`, `barText` hiding; template settings (both modes, widths,
  bad values, duplicates), level colours in both modes, reset pairs (ahead, passed, no
  `resetsAt`), `limits` override; Model `memo` (stored, size limit, cleared, not in events);
  `session.getBar`.
- Integration (`bar-report.test.ts`): the default line `Max 5x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week …`
  (`TZ` fixed in the env); a report with `five_hour` then one without keeps the 5h
  part; a past `resets_at` shows `5h ▱▱▱▱▱▱▱▱▱▱ 0% HH:MM` (old reset + 5h), and `{5h.reset}`
  `5h 0m` with `now` = the reset; `meters: left`,
  `meter width: 6` in `bar.txt`; a bad setting → red item.
- Unit (`settings.ts`): defaults, each error kind, empty file, `setSettingInText` keeps comments
  and refuses bad keys/values, the default text parses to the defaults.
- Integration: run-core creates `settings.yaml`; a write to it emits `settings.changed` to an
  `events.subscribe` client; `mindal settings` / `settings set` (`--json`, refusals) on a temp data
  folder.
- E2E: `mindal settings set bar.height 40` / `bar.font-size 16` change the bar's height and font
  in the open window; a hand-written wrong value shows the message; screenshots.
- Unit (`renderBarTemplate` with a fixed `now`): `{5h.reset}` at `now` = the reset shows `5h 0m`.
- E2E (`session-bar.spec.ts`): the default line with 10-cell meters growing with use, the
  percentage and the clock time; a countdown without seconds through a `bar.txt` with
  `{5h.reset}` (or a `bar set` countdown); a window whose reset passes while shown switches to the
  estimate (`0%` and the new clock time; a `resets_at` a few seconds ahead); the bar's background
  is the sidebar's and its height 28px; screenshots.

### Project's user
- PROJECT_USER: a person who runs Claude Code in Mindal sessions and reads the session bar under
  the terminal (plan, 5h and weekly limits, resets); secondarily an agent or script drawing its own
  bar with `mindal bar set`.
- USER_FACING: yes

## Tasks

### Task 1: Bar items in minutes, with visibility windows, repeats and clock times (user-facing)
- [x] `src/core/types.ts`: `BarColor` = the six names or a hex colour `#rgb`/`#rrggbb` (`isBarColor`, stored lower-case); `from?`/`until?` on `text`, `meter`, `countdown`; `repeat?` on `countdown`; new `time` item `{type: 'time', at, day?: 'auto' | 'never', repeat?, color?, title?, from?, until?}`; doc comments (whole minutes; visibility; repeat; time in local time)
- [x] `src/core/bar.ts`: `parseBarItems` accepts hex colours (the error names both forms), checks the new fields and the `time` type (`repeat` rounded, clamped to 60–31 536 000; `day` one of the two names); `MAX_BAR_ITEMS` 64; `DEFAULT_METER_WIDTH` stays 6
- [x] `src/core/bar.ts`: `formatRemaining` → `1d 4h`, `2h 15m`, `15m`, `0m`; `itemVisible`, `countdownTarget` (with `repeat`), `timeText(at, day, now)` (`HH:MM`, `Ddd HH:MM` when `auto` and not today, 24-hour, local time), `barItemText` for `time`, `barText` only visible items, `nextBarChange(items, now)` (countdown minute change or target, time item repeat target, next local midnight for a visible `auto` time item, `from`/`until`)
- [x] `src/renderer/session-bar.ts`: a hex colour as the span's `style.color` (names stay `data-color`); `bar-time` spans; spans hidden when not visible; one timer to `nextBarChange` (+10 ms, delay capped at one hour) rewriting countdown/time texts and visibility; `text()` joins the shown spans' text; the line hidden while `barShown` is false
- [x] `src/cli/main.ts`: `bar set` help (new fields, `time` item, item limit from `MAX_BAR_ITEMS`), `bar show` help (`--json` prints all items, the shown ones are those with `from ≤ now < until`)
- [x] Unit tests (`tests/unit/bar.test.ts` and the renderer-free parts): `formatRemaining`, parsing of hex colours (valid, upper-case normalized, `#zz` refused), the new fields and `time`, `itemVisible`, `countdownTarget`, `timeText` (today, another day, `never`, with a fixed `TZ`), `barText` hiding, `nextBarChange` (each kind of boundary, nothing to change)
- [x] Update existing unit/integration/E2E expectations that assumed seconds (`15m 30s`, `45s`) or a 32-item limit
- [x] Docs: skill (`src/cli/skill.md`) item format, ARCHITECTURE.md item fields

### Task 2: Template: settings, percentage, clock time and the reset estimate (user-facing)
- [x] `src/core/bar-template.ts`: settings lines `meters: used | left` and `meter width: <1–20>` parsed before the kind check (defaults `used`, 10); a wrong value or a second line of a setting → red item shown whatever the plan
- [x] Meters: value by `meters`, `width` from the setting always written; level colour from the part used (yellow ≥ 75 % used, red ≥ 90 %); tooltips name what the meter shows; `{context}` follows `meters`, `{context.left}` unchanged
- [x] Blocks `{5h.at}` (`time`, `day: 'never'`), `{week.at}` (`day: 'auto'`), `{5h.percent}`/`{week.percent}` (by `meters`); `{5h}`/`{week}` = meter + ` ` + percent + ` ` + at; `{5h.reset}`, `{5h.used}`, `{5h.left}` unchanged
- [x] Reset estimate: with `resetsAt` ahead, each part a pair (real `until: resetsAt`, estimate `from: resetsAt`: meter 0 used, `0%`/`100%`, time and countdown at `resetsAt + length` with `repeat: length`, no level colour, a `|colour` kept, estimate tooltip); with `resetsAt` passed, only the estimate anchored at old reset + n·length; without `resetsAt` as today (lengths 18 000 s and 604 800 s)
- [x] `parseColor` accepts hex colours (`{plan|#ff8800}`, `{"x"|#888}`); the unknown-colour hint names both forms
- [x] `mergeText` merges only items with equal colour, tooltip, `from` and `until`
- [x] `BarTemplateData.limits?` (used instead of `rate_limits` when given) and exported `statusLineLimits(statusLine)`
- [x] `src/cli/bar-default.txt`: comments for the settings, the new blocks, the estimate after a reset; `meters: used` and `meter width: 10` lines; plan lines unchanged
- [x] Unit tests (`tests/unit/bar-template.test.ts`): the default line `Max 5x │ 5h ▰▰▰▰▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▰▰▰▱▱▱ 67% Fri 18:40` (fixed `TZ`); 5h after midnight `HH:MM` only; weekly reset today `HH:MM` only; both `meters` modes, widths, bad and duplicate settings; level colours per mode; reset pairs (ahead, passed, no `resetsAt`), `{5h.reset}` `5h 0m` at `now` = reset; `limits` override; merge with different `from`/`until`; existing tests updated
- [x] Update the existing integration (`bar-report.test.ts`) and E2E (`session-bar.spec.ts`: the default-line regex, the meter tooltips) expectations to the new default line
- [x] Integration (`tests/integration/bar-report.test.ts`, `TZ` fixed in the env): the default line; a past `resets_at` → `5h ▱▱▱▱▱▱▱▱▱▱ 0% HH:MM` (old reset + 5h); `meters: left` and `meter width: 6` in `bar.txt`; a bad setting → red item
- [x] Docs: skill (hex colours in `bar.txt` and `bar set`, template settings, thresholds per mode, new blocks, `{context}` follows `meters`, where each bar setting lives), README (examples, thresholds, minutes), ARCHITECTURE.md (template)

### Task 3: Keep the last limit windows between reports (user-facing)
- [x] `src/core/model.ts`: `setBar {…, memo?}` (any JSON of at most 4 KB serialized, else `invalid_params`), kept with the session, not in the `Session` wire shape, events or `state.json`; replaced or removed on every `setBar`, cleared with the bar (`items: []`, exit); `getBar {session, workspace?}` → `{items, memo}` (`memo` null when none)
- [x] `src/core/core.ts`: `session.getBar` in the dispatch table
- [x] `src/cli/main.ts` `bar report`: `session.getBar` first; windows missing from the status line taken from `memo.limits` read through the same checks as `statusLineLimits`; the plan picked only from the current report; `session.setBar` with `memo: {limits}`; `reportedBarItems(env, cwd, statusLine, now, previousLimits?)`
- [x] Unit tests: Model memo (stored, size limit, cleared on `[]` and exit, not in events or the saved state), `getBar`; `reportedBarItems` with previous limits (window kept until the old reset, estimate after; an API-key report ignores the memo; a malformed memo ignored)
- [x] Integration (`bar-report.test.ts`): a report with `five_hour` then one without keeps the 5h part
- [x] Docs: ARCHITECTURE.md (`session.getBar`, `memo`, data flow), skill if it lists API methods

### Task 4: App settings in `settings.yaml` (user-facing)
- [x] `yaml` added to `dependencies`, pinned
- [x] `src/core/settings.ts`: `SETTINGS` table (`bar.height` 28, 20–48; `bar.font-size` 12, 9–20; `bar.color` `#d4d4d4`, a hex colour `#rgb`/`#rrggbb`; comments), `AppSettings`/`SettingsState` types (in `types.ts`), `parseSettings`, `DEFAULT_SETTINGS_TEXT` (from the table; the comment block of the spec), `settingsPath`, `readSettings`, `ensureSettingsFile`, `setSettingInText` (comments and unknown keys kept; refuses an unknown key, a wrong value, YAML errors, a non-map root or `bar`, naming the file and the problem)
- [x] `src/core/core.ts` (and run-core through it): `ensureSettingsFile` + `readSettings` at start; watch the data folder for `settings.yaml` (debounced ~100 ms), re-read, emit `settings.changed` `{values, errors}` (added to `EVENTS`); `core.settings()`; the watcher closed on shutdown
- [x] `src/main/bridge.ts`, preload, `src/renderer/main.ts`: the initial state carries the `SettingsState`; `settings.changed` reaches the renderer; it sets `--session-bar-height`, `--session-bar-font-size` and `--session-bar-color` on `:root`, and the shown terminal refits to the space left (check that the existing `ResizeObserver` path in `terminal-view.ts` does it; call it if not); errors go to `showError` at start and on each change with errors; a `settings.changed` without errors hides the message if it is a settings message
- [x] `src/cli/main.ts`: `settings` (path, each `key: value` with default and range, errors; `--json` `{path, values, errors}`) and `settings set <key> <value>` (file or default text, `setSettingInText`, `atomicWrite`; refusals are usage errors and write nothing; works without the app)
- [x] Unit tests (`tests/unit/settings.test.ts`): defaults, empty file, each error kind, the default text parses to the defaults, `setSettingInText` keeps comments and unknown keys and refuses bad keys/values/broken YAML/non-map `bar`
- [x] Integration: run-core creates `settings.yaml` in a temp data folder; a write to it emits `settings.changed` to an `events.subscribe` client; `mindal settings` / `settings set` (`--json`, refusals, broken file left unchanged) in `tests/integration/cli.test.ts`
- [x] Docs: skill "Settings" section (the file, the commands, the keys, show a broken-YAML refusal to the person, where each bar setting lives), README, ARCHITECTURE.md (settings, event, CLI table), AGENTS.md (source layout `settings.ts`; the temp data folder holds `settings.yaml`)

### Task 5: The bar's look (user-facing)
- [x] `src/renderer/styles.css`: `--session-bar-height: 28px`, `--session-bar-font-size: 12px`, `--session-bar-color: #d4d4d4` (the bar's text and `[data-color='default']`; `dim`, separators and level colours keep theirs); `#session-bar` background `var(--sidebar-bg)`, font size from the variable, text centred vertically, meters at the font size + 2, top border kept; the error message keeps above the bar
- [x] E2E (`tests/e2e/session-bar.spec.ts`): the default line with 10-cell meters, the percentage and the clock time; a countdown without seconds through a `bar.txt` with `{5h.reset}`; a reset passing while shown switches to the estimate (`0%`, the new clock time; `resets_at` a few seconds ahead); the bar's background is the sidebar's and its height 28px; `{plan|#ff8800}` in `bar.txt` draws the plan in that colour; `mindal settings set bar.height 40`, `bar.font-size 16` and `bar.color '#ffffff'` change the open window's bar, the terminal then has fewer rows (`terminalSize`) and its last row stays above the bar; a hand-written wrong value shows the message, and fixing the file hides it; screenshots in `test-results/screenshots/`
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e` pass; look at the screenshots
- [x] `npm run dist && npm run test:packaged` pass (the packaged app starts with `yaml`)
- [x] Docs: the session bar plan's (`docs/plans/2026-12-08-session-bar.md`) decisions note what this plan changed; AGENTS.md links this plan

## Decisions

- Under a minute a countdown shows `0m`. Proposed by: user. Why: chosen over `<1m`.
- After a reset the meter is cleared and the countdown restarts from the window's full length, anchored at the old reset (old reset + n·length) and rolling over again; the next report corrects it. Proposed by: user. Why: the 5h part vanished after its window ended.
- Meter cells and direction are template settings (`meter width`, default 10; `meters: used|left`, default `used`). Proposed by: user. Why: both ways are wanted, chosen per template.
- The bar takes the sidebar's background, 28px, 12px text (option "a" of the mock-up). Proposed by: user. Why: the line blended into the terminal.
- `DEFAULT_METER_WIDTH` (the default of `bar set` meters) stays 6; the template writes its width. Proposed by: architect. Why: changing it would change what existing `bar set` users see.
- A report without a window keeps the window from the session's previous report: its old used % and countdown until the old reset, the estimate after it. Proposed by: architect. Why: before the old reset, "nothing used" would be wrong.
- The reset is drawn with generic `from`/`until` item fields (a real item until the reset, an estimate item from it) and a countdown `repeat`, not with Claude-specific fields on items. Proposed by: main session. Why: the window switches without a report, and `bar set` users get the same tools.
- The previous report's windows are kept in the Model as `memo` of `session.setBar`, read back with `session.getBar`. Proposed by: main session. Why: `bar report` is a new process each time; reading metadata back from drawn items would need every item to carry it.
- `MAX_BAR_ITEMS` 32 → 64. Proposed by: architect. Why: the pairs double a limit part's items; a customized `bar.txt` that fits today must still fit.
- An existing `bar.txt` without the setting lines gets the defaults (`used`, 10); its comments stay as they were. Proposed by: architect. Why: the task's defaults; the file is the user's.
- The plan is picked only from the current report (its `rate_limits`, the env, `.claude.json`); the memo's windows only fill the limit blocks of the line already picked. Proposed by: user agent. Why: a session switched to an API key would otherwise show estimated subscription limits forever.
- `bar show --json` prints all items, hidden ones too; the skill and its help say the shown ones are those with `from ≤ now < until`. Proposed by: user agent. Why: scripts reading the JSON would find two meters per limit part.
- Not done: redraw the bar when the computer wakes from sleep or the window gets focus (the countdown may lag until its timer fires). Proposed by: user agent. Why: beyond the task.
- Not done: a subscriber with `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN` in the environment gets the API line for any report without `rate_limits` at all (not only before Claude's first answer), so the kept limit parts do not show then. Proposed by: architect. Why: beyond the task; it matters only if Claude Code leaves out `rate_limits` mid-session.
- The default line shows the percentage and the reset time by the clock (`5h ▰▰▰▱▱▱▱▱▱▱ 42% 18:40 │ Week ▰▰▰▰▱▱▱▱▱▱ 67% Fri 18:40`); the countdown stays as `{5h.reset}`. Proposed by: user. Why: Claude's interface shows when the limits reset and the percentage used.
- The 5h reset time never shows a day (as `/usage`); the weekly one shows the weekday only when the reset is not today. Proposed by: user. Why: as Claude Code's `/usage`.
- `{5h}`/`{week}` in an existing `bar.txt` now draw meter + percentage + clock time instead of meter + countdown. Proposed by: main session. Why: the new default is what the user asked for; `{5h.reset}` keeps the countdown for those who want it.
- The clock time is a new public item type `time`, drawn in the window's local time. Proposed by: main session. Why: it must change at midnight and at the reset without a report.
- Not done: a weekly reset 7 days ahead (right after an estimated weekly reset) shows today's weekday (`Tue 18:40` on a Tuesday) and could be read as today; a date would tell them apart. Proposed by: user agent. Why: beyond the task; the spec fixes the `Ddd HH:MM` format.
- The bar's height and font size are app settings in `<data folder>/settings.yaml` (YAML), with `mindal settings` / `settings set` and a section in the skill. Proposed by: user. Why: they belong to the window, not to the template; YAML rather than JSON.
- `mindal settings` and `settings set` read and write the file directly; the running app picks changes up by watching the file. Proposed by: main session. Why: the same path for hand edits, Claude's edits and the CLI; works without a running app.
- `meters` and `meter width` stay in `bar.txt`. Proposed by: user. Why: they shape the template's line.
- `mindal settings set` refuses a `settings.yaml` that does not parse (the YAML error and line, the file left as it is); a file that parses keeps its unknown keys and comments. Proposed by: user agent. Why: a half-done hand edit must not be lost.
- The skill and the README say where each bar setting lives: height and text size in `settings.yaml`, meters and blocks in `bar.txt`. Proposed by: user agent. Why: Claude must pick the right file.
- Not done: a hint in `settings.yaml` about fitting the font size to the height (`height: 20` with `font-size: 20` clips the text). Proposed by: user agent. Why: beyond the task.
- `yaml` is a runtime dependency (`dependencies`), and the task runs `npm run dist && npm run test:packaged`. Proposed by: architect. Why: main requires it at run time; a packaged app without it fails at start.
- Settings errors use the window's existing error message (shown for 5 s at start and on each change with errors), not a message that stays until the file is fixed. Proposed by: architect. Why: the existing component hides itself; the spec asks only that the window shows the problem.
- When `settings.yaml` is fixed, the settings error message is hidden at once (besides its 5 s timeout). Proposed by: user agent. Why: a message about a value no longer in use misleads.
- `bar.color` in `settings.yaml`: the bar's default text colour, a hex colour (`#rgb`/`#rrggbb`), default `#d4d4d4`; it also colours `default` items, while `dim`, separators and the level colours keep theirs. Proposed by: user (the setting), main session (format and scope). Why: the bar's own colour, without touching the warning colours.
- Bar item colours may be hex (`#rgb`/`#rrggbb`) as well as the six names, in `bar.txt` (`{plan|#ff8800}`) and in `bar set` items. Proposed by: user. Why: colour any element as wanted; `bar.color` in the settings stays the colour of the rest.
- The window hides the bar, and `bar show` prints `(empty)`, while no item other than a separator is shown (all outside `from`/`until`); a bar of separators alone also draws no line. Proposed by: user agent (the behaviour), review (separators). Why: a script cannot tell "nothing shown" from an empty line, and a lone `│` strip means nothing.
- The estimate after a reset draws the meter and percentages only when the report had the used percentage (as the reported part does); a window with only a reset time gets only the clock time and countdown estimate. Proposed by: coder. Why: the line keeps its shape through the reset.
- The default line has no countdown any more, so the E2E check of a countdown ticking by the minute moves to Task 5 (a `bar.txt` with `{5h.reset}`); the `bar set` countdown E2E still runs. Proposed by: coder. Why: Task 5 lists that test.
- Not done: a `{context.percent}` block following `meters` (with `meters: used`, the context meter shows the part used next to `{context.left}`). Proposed by: user agent. Why: beyond the task.
- Not done: at 95 % used a 10-cell meter rounds to full and looks like the limit is hit. Proposed by: user agent. Why: beyond the task.
- A `setBar` with `memo: null` removes the memo (as one without `memo`), and the 4 KB limit counts UTF-8 bytes of the JSON. Proposed by: coder. Why: `getBar` reports no memo as null, so null cannot be a kept value; bytes bound what the Model holds.
- Not done: the skill does not say that `bar clear`, `bar set` and Claude Code's end forget the kept limit windows. Proposed by: user agent. Why: beyond the task.
- Not done: a `bar clear` (or the SessionEnd hook) landing between a report's `session.getBar` and `session.setBar` is undone by that report, memo included; a version check on `setBar` would close it. Proposed by: review. Why: the same race already existed for the items; the window is milliseconds and the next SessionEnd or exit clears again.
- A previous report's window without a reset time is not kept. Proposed by: review. Why: no estimate could ever replace it, so it would show its old percentage as current for ever.
- The settings in use live in the Model (`getSettings`/`setSettings`, never in `state.json`); `core.settings()` and the window's `app.state` read them there, and `settings.changed` goes out through the Model's events. Proposed by: coder. Why: the Model is the single source of truth, and the bridge and the API server already follow its events.
- `settings.changed` is sent on every re-read of `settings.yaml`, also when nothing changed. Proposed by: coder. Why: each save of a file with a mistake shows the message again.
- An `events.subscribe` with a workspace filter does not get `settings.changed`. Proposed by: coder. Why: the settings belong to no workspace; `mindal events --workspace` promises only that workspace's events.
- `settings set` replaces a value's text in place (the comment's column kept where the spaces allow) and keeps the file's mode; a key or section that is missing is added through the YAML document. Proposed by: coder. Why: a hand-aligned file stays as the person wrote it.
- The settings' problems show one per line in the window's error message (`white-space: pre-line`). Proposed by: coder. Why: a file can have several problems at once.
- Not done: an unknown setting such as `bar.colour` could suggest the nearest key (`bar.color`). Proposed by: user agent. Why: beyond the task.
- The settings' JSON (`settings --json`, `settings.changed`, `app.state`) uses the file's keys (`{"bar": {"font-size": …}}`); `AppSettings` has the same shape, without a conversion. Proposed by: review. Why: a script reading `bar["font-size"]` after `settings set bar.font-size` must find it.
- A `settings.yaml` that is a symbolic link stays one: `settings set` and the first start write the linked file (`linkTarget`), and the core watches the linked file's folder too. Proposed by: review. Why: a settings file kept in a dotfiles repository must keep getting the changes.
- An alias (`font-size: *h`) reads as its anchored value; `settings set` refuses to change a value that another setting shares through an anchor. Proposed by: review. Why: editing the anchored value would silently change the other setting too.
- The settings watcher starts before the first read of `settings.yaml`. Proposed by: review. Why: a change saved while the core starts would otherwise never reach the Model.
- E2E checks of a larger bar (`bar.height 40`) assert that the terminal refits with no room left for another row and its last row above the bar, and that it has fewer rows than without a bar, not fewer than with a 28px bar. Proposed by: coder. Why: the 12px more may still fit the same rows (a 15px row: 732px and 720px both give 48 rows).
- The packaged smoke test also runs `mindal settings --json` and checks the defaults the app wrote to `settings.yaml`. Proposed by: coder. Why: it shows the `yaml` package loads in the packaged main and CLI, beyond the app merely starting.
