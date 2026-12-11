# Session bar: graphic meters

## Specification

### Goal
The session bar's meters can be drawn as a real bar (a rounded track filled smoothly to the
value) as well as with the `▰▱` characters; both kinds stay available, the characters stay the
default.

### Requirements
- A meter item gets an optional field `style`: `"text"` (`▰▱`, as before) or `"graphic"` (a
  drawn bar). Without `style` a meter is text, as before, also for `mindal bar set`. Any other
  value is dropped, like an unknown key: the meter is text.
- The template gets a setting `meter style: text | graphic` (default `text`) for every meter it
  draws (`{5h}`, `{5h.meter}`, `{week…}`, `{context}`). A wrong value or a second line is a red
  item, as for the other settings. With `graphic` the template writes `style: "graphic"` on each
  meter; with `text` its meters stay as they are now (no `style` field), so nothing changes for
  a user who does not set it.
- The built-in template has the line `meter style: text`; its comment describes the setting.
- A graphic meter: a track 4 px high with rounded ends, centred on the line; the empty
  part a faint track, the filled part the meter's colour (the line's colour, a level colour, a
  `color`); the fill is exact (42 % is 42 % of the length), a value above 0 always shows a sliver.
  Its length is the same as the `▰▱` meter of that width, so switching the style does not move
  the line.
- Text output keeps characters: `mindal bar show` and the window's `mindalDebug.bar()` give
  `▰▱` for both styles.
- The `bar set` help, the skill, `ARCHITECTURE.md` and the README describe the field and setting.

### Out of scope
- A per-block style in the template (`|` already means a colour there).
- Animation of the fill, other shapes (thin line, segments), a width in pixels.

### Acceptance criteria
- `parseBarItems` keeps `style` when given, leaves it out when absent or unknown.
- The default template draws meters exactly as before (no `style`); `meter style: graphic` draws
  `style: "graphic"`; `meter style: round` is a red item and the default is used.
- In the window a graphic meter is a track with a fill whose width is the value's part of the
  track, coloured by the item's colour; a meter without `style` or with `"text"` is `▰▱` as
  before; both are equally long (E2E, with a screenshot).
- `bar show` prints `▰▱` for a graphic meter.

## Architecture

### Overview
The meter item keeps one type (`meter`) and gains an optional `style`. Core code only checks
and carries it; the template sets it from a new setting; the renderer draws a graphic meter with
CSS over the same `▰▱` text (only when its `style` is `graphic`; the default stays `text`), made invisible, so the length, the text the line reports
(`mindalDebug.bar()`) and the redraw code stay as they are.

### Components and changes

1. **Types** (`src/core/types.ts`)
   - `export const BAR_METER_STYLES = ['text', 'graphic'] as const; export type BarMeterStyle`.
   - Meter item: `{ type: 'meter'; value: number; width?: number; style?: BarMeterStyle } & BarItemStyle`.
   - The `BarItem` doc comment: a meter is drawn as `▰▱` (`text`, the default) or a rounded bar
     (`graphic`).

2. **Items** (`src/core/bar.ts`)
   - `DEFAULT_METER_STYLE: BarMeterStyle = 'text'`.
   - `parseItem`'s meter case: `style` absent/null → not set; a string in `BAR_METER_STYLES` →
     kept; anything else dropped (the meter is text; see the last decision).
   - `meterText`, `barItemText`, `barText`: unchanged — both styles give `▰▱` as text
     (`mindal bar show`, the window's text).
   - `parseBarItems`' doc comment names `style`.

3. **Template** (`src/core/bar-template.ts`)
   - `BarTemplateSettings` gains `meterStyle: BarMeterStyle`, default `DEFAULT_METER_STYLE`.
   - `SETTING_KEYS` gains `'meter style'`; `readSetting` accepts `graphic` / `text`, otherwise a
     red item `<where>: meter style "<value>"?` with the tooltip
     `meter style must be "text" or "graphic"; the default "text" is used` (same shape as the
     `meters` error). A second line is a red item through the existing duplicate-setting path.
   - `meterItem` and `contextBlock` write `style: 'graphic'` on every meter when the setting is
     `graphic`, and no `style` when it is `text` (the items stay exactly as today). The header
     comment lists the setting.

4. **Default template** (`src/cli/bar-default.txt`)
   - Settings comment: `meter style: text | graphic   meters as ▰▱ characters or as a drawn bar`.
   - The line `meter style: text` after `meter width: 10`. The `{5h}`/`{5h.meter}` comment
     examples keep `▰▱`.
   - A user's existing `bar.txt` is not touched: without the line its meters stay `▰▱`.

5. **Window** (`src/renderer/session-bar.ts`, `src/renderer/styles.css`)
   - `build()`: a meter span gets `data-style` = `item.style ?? 'text'` and, for a graphic
     meter, the inline CSS variable `--meter-empty`: the part of the track left unfilled,
     `<(1 − value)·100>%` exactly, and for a value above 0 at most `calc(100% - 2px)` (a 2 px
     sliver); `100%` for value 0.
   - The span's text stays `▰▱` (`refresh()` and `text()` unchanged).
   - CSS for `#session-bar .bar-meter[data-style='graphic']`: `display: inline-block` (an atomic
     box: a line too narrow for it cuts it whole at the `…`, nothing of it runs past it; the
     `white-space: pre` of every bar span stays), an explicit height and line-height that keep the
     line's height; the glyphs
     invisible (`-webkit-text-fill-color: transparent`, the `color` kept for `currentColor`), so
     the span keeps the exact length of the `▰▱` meter of that width in the same font and size.
     The span's own box is the track, 4 px high, centred vertically, `border-radius: 2px`,
     painted by two backgrounds: the track `color-mix(in srgb, currentColor 25%, transparent)`
     and over it the fill, a `currentColor` gradient sized `calc(100% - var(--meter-empty))`
     wide with no repeat, so the fill is exactly the value's part of the track and, clipped by the
     rounded corners, keeps the track's rounded left end (its right end straight, rounded only
     when full); small values stay distinct (1 % ≠ 8 %). No positioned pseudo elements or
     `opacity`, which paint in their own layer past the `…`. The level and item colours already
     set the span's `color` (`data-color` or an inline hex), so both backgrounds follow them.
     Vertical centring is tuned by screenshot so the bar sits on the text's
     middle (as the `▰▱` glyphs do now).
   - The meter span keeps `role="meter"` and its `aria-value*` attributes.

6. **CLI help** (`src/cli/main.ts`): the `bar set` details line for a meter:
   `{"type": "meter", "value": 0.4, "width": 6}  ▰▰▱▱▱▱ (value 0–1, width 1–20; "style":
   "graphic" draws a bar of the same length)`.

7. **Docs**
   - `src/cli/skill.md`: the meter item with `style`; the settings list and the quoted default
     template with `meter style: text`; the settings paragraph; a note that with `graphic` the
     window draws bars while `bar show` and the examples print `▰▱`.
   - `README.md`: the template settings sentence names `meter style: graphic` (drawn bars; `bar
     show` still prints `▰▱`).
   - The `bar set` help and the skill say plainly: `style` is `text` (default) or `graphic`; an
     item without `style` (also in `bar show --json`) is text; `"style": "graphic"` draws a bar; `style` on another item is dropped like any unknown key; `color`, `title`,
     `from`/`until` and `width` work on both styles.
   - `ARCHITECTURE.md`: the item shape (`style?`), the template's settings, the window's drawing
     of a graphic meter; the test table lines for the new tests.
   - `AGENTS.md`: a link to this plan in the plan list.

- Length: the graphic meter's length comes from its own transparent `▰▱` text, not from
  `width × 1ch`, so it equals the text meter's on every OS even where the glyphs come from a
  fallback font (the spec's "same length as the `▰▱` meter" is what this keeps).

### Data flow
`mindal bar set` / `bar report` → `parseBarItems` (keeps `style`) → `Session.bar` →
`session.bar` event → `SessionBar.build()` (`data-style`, `--meter-empty`) → CSS draws the track
and the fill. `bar show` → `barText` → `▰▱`.

### Tests
- Unit `tests/unit/bar.test.ts`: `style` kept for both values, absent stays absent, `"round"` and
  `1` dropped; `barText` of a graphic meter
  is `▰▱`.
- Unit `tests/unit/bar-template.test.ts`: existing expectations unchanged (no `style`);
  `meter style: text` gives the same items; `meter style: graphic` gives `style: 'graphic'` on
  every meter (5h, week, context, the estimates); `meter style: round` and a second
  `meter style` line are red items with the default used.
- Other tests that compare meter items exactly stay as they are.
- Unit `tests/unit/skill-bar.test.ts` and `tests/unit/bar-template-file.test.ts`: still pass with
  the new default line (the quoted default template includes it).
- Integration `tests/integration/cli.test.ts`: `bar set` with `"style": "graphic"` then `bar show`
  prints `▰▱`; `"style": "round"` exits 2 naming the item. `tests/integration/bar-report.test.ts`:
  the default meters carry no `style`; `meter style: graphic` in `bar.txt` gives `style: 'graphic'`.
- E2E `tests/e2e/session-bar.spec.ts`: `bar set` with a graphic meter (value 0.42, width 10,
  yellow), a meter without `style` (width 10, drawn `▰▱`) and a graphic meter of value 0: the graphic span has the same
  width (±1 px) as the text one; the painted fill (pixels of the yellow level colour along the meter's
  middle row in a screenshot clip) is 42 % (±1 px) of the meter's width; the value-0 meter has
  no fill pixels (screenshot pixels divided by `devicePixelRatio`; a pixel counts as fill only near
  the full colour, so the 25 % track and antialiased edges are not counted); a value of 0.01 shows a fill of at least 2 px and less than a 0.08 one; `mindalDebug.bar()` gives `▰▱` for all three; screenshot
  `session-bar-graphic-meters`. A `bar.txt` with `meter style: graphic` and the default lines, in a window narrow enough to cut it: the meter
  cut whole at the `…` (checked on painted pixels of a clip between the `…` and the padding edge,
  not on the meter's box, which Chromium keeps in layout past the edge); screenshot `session-bar-graphic-narrow`.
  The existing checks and screenshots of the default line stay as they are (`▰▱`).

### Project's user
- PROJECT_USER: a person working in the Mindal window who reads the session bar under the terminal; also an agent or script that draws its own bar with `mindal bar set`, and a person who edits `<dataDir>/bar.txt`
- USER_FACING: yes

## Tasks

### Task 1: Meter style in bar items and the template (user-facing)
- [x] `src/core/types.ts`: `BAR_METER_STYLES = ['text', 'graphic'] as const`, `BarMeterStyle`; meter item `style?: BarMeterStyle`; the `BarItem` doc comment (`text` default, `graphic` a rounded bar)
- [x] `src/core/bar.ts`: `DEFAULT_METER_STYLE = 'text'`; `parseItem`'s meter case keeps a valid `style`, leaves it out when absent/null, fails `style must be one of: text, graphic` otherwise; `parseBarItems`' doc comment; `barItemText`/`barText` unchanged (`▰▱` for both)
- [x] `src/core/bar-template.ts`: setting `meter style` (`text` | `graphic`, default `text`), wrong value → red item `<where>: meter style "<value>"?` with tooltip `meter style must be "text" or "graphic"; the default "text" is used`, a second line through the duplicate path; `meterItem` and `contextBlock` write `style: 'graphic'` only with `graphic`; header comment
- [x] `src/cli/bar-default.txt`: settings comment `meter style: text | graphic` and the line `meter style: text` after `meter width: 10`
- [x] Tests: `tests/unit/bar.test.ts` (style kept for both, absent stays absent, `"round"` and `1` rejected with `items[0]: style must be one of: text, graphic`, `barText` of a graphic meter is `▰▱`); `tests/unit/bar-template.test.ts` (`meter style: text` = the items of today, `graphic` puts `style: 'graphic'` on every meter incl. context and the estimates, `round` and a second line red with the default used); `tests/integration/cli.test.ts` (`bar set` with `"style": "graphic"` then `bar show` prints `▰▱`, `--json` keeps `style`; `"style": "round"` exits 2 naming the item); `tests/integration/bar-report.test.ts` (default meters have no `style`; `meter style: graphic` in `bar.txt` gives `style: 'graphic'`); `tests/unit/bar-template-file.test.ts` expects the settings block `meters: used\nmeter width: 10\nmeter style: text\n\nsubscription: `; `skill-bar.test.ts` passes (update `src/cli/skill.md`'s quoted default template with the new line, nothing more in the skill here)
- [x] `ARCHITECTURE.md`: the item shape (`style?`), the template's `meter style` setting, the test table lines for this task's tests
- [x] `npm run typecheck`, `npm test`

### Task 2: Draw graphic meters in the window (user-facing)
- [x] `src/renderer/session-bar.ts` `build()`: meter span `data-style` = `item.style ?? 'text'`; a graphic one gets the inline CSS variable `--meter-empty` = `<(1 − value)·100>%`, for a value above 0 at most `calc(100% - 2px)`, `100%` for 0; text, `role="meter"` and `aria-*` unchanged; the header comment
- [x] `src/renderer/styles.css`: `#session-bar .bar-meter[data-style='graphic']` as `display: inline-block` (the `white-space: pre` of every bar span kept), explicit height/line-height that keep the line's height, glyphs transparent (`-webkit-text-fill-color: transparent`, `color` kept); the box is the track (6 px high, centred, `border-radius: 3px`), painted by backgrounds: the track `color-mix(in srgb, currentColor 25%, transparent)`, the fill a `currentColor` gradient sized `calc(100% - var(--meter-empty))`; tune vertical centring by screenshot against the text and the `▰▱` meter
- [x] E2E `tests/e2e/session-bar.spec.ts`: `bar set` with a graphic meter (0.42, width 10, yellow), a meter without `style` (width 10), a graphic meter of 0, graphic meters of 0.01 and 0.08: equal widths (±1 px) of graphic and text; painted fill pixels (screenshot clip of the middle row, divided by `devicePixelRatio`, only pixels near the full colour) 42 % (±1 px) of the width; none for 0; 0.01 at least 2 px and less than 0.08; `mindalDebug.bar()` gives `▰▱` for all; screenshot `session-bar-graphic-meters`. A `bar.txt` with `meter style: graphic` and the default lines from `bar report` in a window narrow enough to cut the line: the `…` is painted (pixels below the meter's box between the meter's start and the padding edge) and no meter pixels on the meter's middle row there; screenshot `session-bar-graphic-narrow`. Existing checks and screenshots unchanged
- [x] `ARCHITECTURE.md`: the window's drawing of a graphic meter, the E2E line for the new checks
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e`; look at the screenshots

### Task 3: Describe meter styles in the help and the docs (user-facing)
- [x] `src/cli/main.ts` `bar set` details: the meter line names `"style": "graphic"` (a bar of the same length; default `text`, `▰▱`)
- [x] `src/cli/skill.md`: the meter item's `style` (default `text`; an item without it, also in `bar show --json`, is text; `graphic` draws a bar of the same length; `style` on another item is dropped like any unknown key; `color`, `title`, `from`/`until`, `width` work on both); the settings list and paragraph with `meter style`; that with `graphic` the window draws bars while `bar show` and the examples print `▰▱`
- [x] `README.md`: the template settings sentence names `meter style: graphic` (drawn bars; `bar show` still prints `▰▱`); the `bar set` row if it lists meter fields
- [x] `AGENTS.md`: link this plan in the plan list
- [x] `npm run typecheck`, `npm test` (`skill-bar.test.ts` checks the skill against the code)

## Decisions

- One field `style` on the meter item, not two item types. Proposed by: user. Why: the user preferred one meter with a style to two differently named items.
- The style values are `text` and `graphic`. Proposed by: main session. Why: `meter style: graphic` reads on its own in `bar.txt`; `ui` (the user's own word) would not tell an English reader what it draws.
- The default stays `text`, for `bar set` and the template; the built-in template says `meter style: text`. Proposed by: user. Why: nothing changes for anyone who does not ask for the graphic meter.
- With `meter style: text` the template writes no `style` on its meters. Proposed by: main session. Why: the items, `bar show --json` and the tests stay exactly as today for a user who does not set it.
- The template's style is one setting line for all its meters, not a per-block suffix. Proposed by: main session. Why: it matches `meters` and `meter width`, and `|` in a block is already its colour.
- A rounded track about 6 px high, filled smoothly. Proposed by: main session. Why: a 2–3 px line is barely visible in a 28 px bar, a full-height bar outweighs the text, and segments would only redraw `▰▱` and lose the exact fill.
- The graphic meter's length comes from its own `▰▱` text made transparent, with the track and the fill drawn by `::before` / `::after` over it. Proposed by: architect. Why: the length equals the text meter's on every OS even where the glyphs come from a fallback font, `mindalDebug.bar()` keeps `▰▱`, and `refresh()` writing the text cannot remove the drawing. Superseded by the last decision (backgrounds instead of pseudo elements).
- The graphic meter is an `inline-block`. Proposed by: architect. Why: a line too narrow for it is cut at the `…` with the meter hidden whole; on an inline span the pseudo elements would run past the `…`.
- The fill is the full track box cut from the right by `clip-path` (exact part, 2 px minimum above 0), not a rounded dot of at least 6 px. Proposed by: user agent. Why: a 6 px minimum made 1 %–8 % look the same, the range watched most. Superseded by the last decision (backgrounds instead of pseudo elements).
- `bar show` and the window's text for tests print a graphic meter as `▰▱`. Proposed by: main session. Why: plain text has no graphics, and the same text for both styles keeps scripts and the skill's examples valid.
- The E2E measures painted pixels (divided by `devicePixelRatio`, only pixels near the full colour), not element boxes. Proposed by: architect. Why: Chromium keeps an ellipsis-hidden inline-block in layout past the edge, and the fill is a clip, not a box.
- `ARCHITECTURE.md` describes the window's graphic meter from Task 1 on, before Task 2 draws it. Proposed by: review (declined by main session). Why: all three tasks land in one pull request, so `main` never has the text without the drawing.
- The graphic meter is painted with the span's own backgrounds (the track `color-mix(in srgb, currentColor 25%, transparent)`, the fill a `currentColor` gradient sized `calc(100% - var(--meter-empty))`, clipped by `border-radius: 3px`), not with `::before`/`::after` and `clip-path`; it is raised 1 px with `margin-bottom: 2px` under `vertical-align: middle`. Proposed by: implementer (Task 2). Why: the absolutely positioned pseudo elements (with `position: relative` on the span) and `opacity` paint in their own layer, which Chromium's `text-overflow: ellipsis` does not hide, so a cut meter was drawn past the `…` (seen in the narrow screenshot); backgrounds of a plain inline-block are hidden whole with it. The fill stays exact with a 2 px sliver and a round left end; the margin puts the track on the digits' middle, as the screenshot showed.
- An unknown meter `style` is dropped (the meter is text) instead of `invalid_params`; `meter style` in `bar.txt` with a wrong value stays a red item. Proposed by: review, decided by the user. Why: a script for a newer Mindal with another style still draws `▰▱` here, as unknown keys already allow; in `bar.txt` the wrong value is the user's own typo, worth seeing.
- The track is 4 px high, not 6 px. Proposed by: user. Why: 6 px looked too thick next to the text in the screenshots.
