# Session bar: model effort and spacers

## Specification

### Goal
The session bar shows the model's reasoning effort and can push items apart with spacers, so a
line can have a left, a middle and a right group; the default line sits at the right.

### Requirements
- A new template block `{effort}`: the session's effort level from the status line JSON
  (`effort.level`) as a symbol and the word: `◔ low`, `◑ medium`, `◕ high`, `● xhigh`, `● max`;
  an unknown level shows the word alone. Its tooltip says what it is (`Reasoning effort: high`).
  No `effort` in the JSON (a model without effort) → the block has no data, like other blocks,
  and its part of the line is left out. A colour works as for other blocks: `{effort|blue}`.
- A new template block `{spacer}`: takes all the free width of the line; several spacers share it
  equally; when the line is too narrow they shrink to nothing first, then the line is cut at the
  right as today.
- A spacer is also a boundary of a part of the line, like `│` but drawn as empty space: in
  `Week {week} {spacer} {model}`, no weekly data drops `Week` and keeps the model.
- A new bar item `{"type": "spacer"}` for `mindal bar set` (and the API), with the same meaning.
  A line of spacers and separators alone is not shown. `mindal bar show` prints a spacer as
  two spaces between items and nothing at the line's start or end.
- The built-in template puts the line at the right and shows the model and effort:
  subscription and free: `{spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week}`,
  extra: the same plus `│ extra {cost}`, api and cloud: `{spacer}{plan} │ {model} {effort} │ {cost}`.
  Its comment block describes `{effort}` and `{spacer}`. A user's own `bar.txt` is not changed.
- The `bar set` help, the skill text, `ARCHITECTURE.md` and the README (if it lists blocks)
  describe the new block and item.

### Out of scope
- Parts of the effort block (`{effort.level}`, `{effort.icon}`), a level from settings or env
  when the status line has none, `thinking.enabled`.
- Spacers with a fixed or minimum width.

### Acceptance criteria
- A status line JSON with `effort.level: "high"` and the default template gives a bar whose text
  holds `Opus … ◕ high`; without `effort` the model stays and no effort text is shown.
- Each of the five levels shows its symbol; an unknown level (`"turbo"`) shows `turbo` alone.
- `{spacer}` in a template yields a `spacer` item; a part made empty by missing data next to a
  spacer is dropped while the spacer stays.
- `mindal bar set` accepts `{"type":"spacer"}`; `bar show` prints it as described.
- In the window (E2E), a bar `text, spacer, text` draws the second text at the right edge of the
  line; two spacers around a middle text centre it; the default line ends at the right edge.
  Screenshots in `test-results/screenshots/` show it.
- `npm run typecheck`, `npm test` and `npm run test:e2e` pass.

## Architecture

### Overview
Two additions to the session bar, both following the existing split: the item model and its
text in `src/core/bar.ts` (no Node APIs), the template in `src/core/bar-template.ts`, the window's
drawing in `src/renderer/session-bar.ts` + `styles.css`, docs in the template's comments, the
skill, the README, `ARCHITECTURE.md` and `mindal bar set --help`.

- `{effort}` is one more template block, filled from the status line JSON's `effort.level`.
- A spacer is one more bar item type, `{"type": "spacer"}`, with no other fields (like a
  separator); `{spacer}` in a template yields it and is also a part boundary.

### Components and changes

**`src/core/types.ts`**
- `BarItem` gains `| { type: 'spacer' }`; its doc comment describes it ("takes the line's free
  width; several share it equally; they shrink to nothing first when the line is too narrow").

**`src/core/bar.ts`**
- `BAR_ITEM_TYPES` gains `'spacer'`; `parseItem` returns `{ type: 'spacer' }` (other keys
  dropped, as for a separator).
- A helper `isLayoutItem(item)`: a separator or a spacer. `itemVisible` → always true for it;
  `barShown` → true only when some non-layout item is visible (a line of separators and
  spacers alone is not shown); `nextBarChange` skips layout items.
- `barItemText(spacer)` → `''` (the window draws it as width, not text).
- `barText(items, now)`: the visible items' texts back to back, where each run of spacers
  between two drawn items becomes two spaces and a run at the start or end becomes nothing.
  (`bar show` and the window's `text()` use it.)

**`src/core/bar-template.ts`**
- `BAR_TEMPLATE_BLOCKS` gains `'effort'` and `'spacer'` (so the "unknown block" hint and the
  skill test list them).
- `effortBlock(statusLine, color)`: `statusLine.effort.level`, a non-empty string after trim,
  else no data (`[]`). Symbols by lower-cased level: `low ◔`, `medium ◑`, `high ◕`,
  `xhigh ●`, `max ●`; text `"<symbol> <level>"`, or the level alone when unknown; tooltip
  `Reasoning effort: <level>`; the colour as for other blocks. Text shortened by `textItem`.
- Tokens gain `{ type: 'spacer' }`. `readBlock` turns `{spacer}` into that token; `{spacer|…}`
  with a colour is a mistake (a red item: a spacer takes no colour).
- `renderLine`: the line is first split at `{spacer}` into segments; each segment is drawn
  exactly as a whole line is today (split at `│` into parts; a part whose blocks all have no
  data goes with one neighbouring separator; a part without blocks or with an error stays; on
  a side that touches a spacer the plain text always loses its spaces and a part left drawing
  nothing goes with its separator, so no `│` and no stray spaces stand next to a spacer; the
  line's own start and end are treated exactly as today: trimmed only where a dropped part
  moved the edge, so a line without spacers draws as before). The segments'
  items are then joined with one `spacer` item for each `{spacer}`. Spacers are never dropped
  and never merged: a leading `{spacer}` stays even though the segment before it is empty
  (that is how a line is pushed right), and `A {spacer} B {spacer} C` with no data for `B`
  keeps both spacers. Examples: `Week {week} {spacer} {model}` without weekly data → spacer,
  `Opus`; `{spacer} │ {model}` → spacer, model (no `│`); `A │ B {spacer} C` without data for
  `B` → `A`, spacer, `C`.
- Inside a kept part, a block with no data takes one adjacent space with it: the space just
  before it, or the one just after it when there is none before. So ` {model} {effort} `
  without effort draws ` Opus ` and without a model ` ◕ high ` (no doubled gap next to `│`);
  the existing expectation `'{plan} │ {cost} {bad}'` → `'Max 5x │  {bad?}'` becomes
  `'Max 5x │ {bad?}'`.
- `withBarErrors`: `isGap` also counts a spacer, so a cut line does not end with one before
  the red `…`; `partnerCut` skips spacers as it skips separators.

**`src/cli/bar-default.txt`**
- New lines:
  ```
  subscription: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week}
  extra: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week} │ extra {cost}
  api: {spacer}{plan} │ {model} {effort} │ {cost}
  cloud: {spacer}{plan} │ {model} {effort} │ {cost}
  free: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week}
  ```
  The comment block documents `{effort}` (the symbols, "absent for a model without effort")
  and `{spacer}` (free width, shared, a part boundary, shrinks first). `bar customize` still
  keeps an existing `bar.txt` untouched.

**`src/renderer/session-bar.ts` + `styles.css`**
- A spacer is a `span.bar-spacer`, `display: inline-block`, empty, whose `width` the bar sets.
  The line keeps its current inline layout, so `white-space: nowrap; overflow: hidden;
  text-overflow: ellipsis` still cuts a too-long line at the right with `…`.
- `SessionBar.layout()`: sets every spacer's width to 0, measures the free width (the
  element's content width minus the drawn items' width, from `getBoundingClientRect` of the
  first and last shown span), and gives each spacer `floor(free / n)` px (never negative, so
  rounding never triggers the ellipsis). Runs after `build`/`refresh` (texts change), from a
  `ResizeObserver` on the element (window and sidebar resizes), after `document.fonts.ready`,
  and when the app settings change (`main.ts` calls `sessionBar.layout()` in `applySettings`:
  the font size changes text widths without resizing the element). Nothing is measured while
  the line is hidden.
- `text()` returns `barText(this.items, now)` while shown (spacers as two spaces), `''` when
  hidden.
- `mindalDebug` gains nothing new; E2E reads span rectangles directly with
  `window.evaluate`.

**`src/cli/main.ts`** — `bar set` details list `{"type": "spacer"}`; `bar show`'s text uses the
new `barText` (no code change beyond the help).

**Docs** — `src/cli/skill.md` (items list, the default template, block table rows `{effort}`
and `{spacer}`, the parts rule, the sample status line JSON gains `"effort": {"level": "high"}`,
the examples of edits rebased on the new default: "Add the model's name" becomes an example
that moves groups with spacers, e.g. plan left, model and effort in the middle, limits right;
a spacer, like a separator, takes no `color`, `title`, `from` or `until` ("every item but a
separator or a spacer may have …"), `{spacer|blue}` is a mistake; spacers split the free width equally, so
a group between two spacers is centred only when the groups on both sides are equally wide
(the example says "between the plan and the limits", not "centred"); text next to a spacer loses
its spaces, so `{spacer}` may be written with or without spaces around it; deleting `bar.txt`
brings the new default back), README (the `bar set` row, the example
default line (`Max 5x │ 5h … │ Week …`) and the blocks list), `ARCHITECTURE.md` (item types, template blocks, the window's spacer layout, tests).

### Data flow
Claude Code → status line JSON (with `effort.level`) → `mindal bar report` →
`renderBarTemplate` (blocks incl. `{effort}`, spacer tokens → `spacer` items) →
`parseBarItems` → `session.setBar` → Model → window → `SessionBar.build/refresh/layout`.
`mindal bar set` → `parseBarItems` (accepts `spacer`) → same path. `bar show` → `barText`.

### Tests
- `tests/unit/bar.test.ts`: `parseBarItems` accepts `spacer` and drops extra keys; `barShown`
  false for spacers/separators only; `barText` spacer rules (between, runs, edges);
  `nextBarChange` ignores spacers.
- `tests/unit/bar-template.test.ts`: `{effort}` for the five levels, unknown level, missing
  `effort`, colour, tooltip; `{spacer}` → item; part dropping around spacers (the spec's
  `Week {week} {spacer} {model}` case, `{spacer} │ {model}`, `A │ B {spacer} C`, two spacers
  kept when the segment between them is empty, a leading and a trailing spacer kept);
  text trimmed next to a spacer; `{spacer|red}` is a red item; the new default per plan.
- `tests/unit/skill-bar.test.ts` and `tests/unit/cli.test.ts` (`reportedBarItems`) keep
  passing against the updated skill and default (their expected default lines updated).
- `tests/integration/bar-report.test.ts`, `tests/integration/cli.test.ts`: the new default line
  texts; `bar set` with a spacer and `bar show` printing it.
- `tests/e2e/session-bar.spec.ts`: updated default-line texts (`bar()` now includes model and
  effort); new test: `bar set` `text, spacer, text` → the last span's right edge within 2 px
  of the bar's content right edge; `text, spacer, text, spacer, text` → the middle text's
  centre within 2 px of the bar's centre (when both outer texts have equal width); the default
  line from `bar report` ends at the right edge (the "left-aligned" check of the existing test
  changes to this); in a narrow window the default line overflows and the bar still has
  `text-overflow: ellipsis` (cut at the right with `…`); screenshots.

### Project's user
- PROJECT_USER: the person who runs Claude Code in Mindal sessions and reads the session bar
  under the terminal; also agents (Claude Code with the `mindal` skill) that change the bar
  with `mindal bar set` and `bar.txt`.
- USER_FACING: yes

## Tasks

### Task 1: The spacer item and its layout in the window (user-facing)
- [x] `src/core/types.ts`: `BarItem` gains `{ type: 'spacer' }`; the doc comment describes it (free width shared equally, shrinks to nothing first, no other fields).
- [x] `src/core/bar.ts`: `'spacer'` in `BAR_ITEM_TYPES`, `parseItem` returns `{ type: 'spacer' }` (other keys dropped); an `isLayoutItem` helper (separator or spacer) used by `itemVisible`, `barShown` (a line of separators and spacers alone is not shown) and `nextBarChange`; `barItemText(spacer)` → `''`; `barText`: each run of spacers between two drawn (visible) items → two spaces, a run at the start or end of the visible items → nothing. Check every other `type === 'separator'` test in `src/` by hand.
- [x] `src/renderer/session-bar.ts` + `styles.css`: a spacer is an empty `span.bar-spacer` (`display: inline-block`), the line keeps its inline layout with `nowrap`, `overflow: hidden`, `text-overflow: ellipsis`. `SessionBar.layout()`: widths to 0, free width = content width − drawn items' width (rects of the first and last shown span), each spacer `floor(free / n)` px, never negative; nothing measured while hidden. Called after `build`/`refresh`, from a `ResizeObserver` on the element, after `document.fonts.ready`, and from `applySettings` in `src/renderer/main.ts`. `text()` returns `barText(items, now)` while shown.
- [x] `src/core/bar-template.ts` `withBarErrors`: `isGap` counts a spacer; `partnerCut` skips spacers (the new type makes it fail to typecheck otherwise).
- [x] `src/cli/main.ts`: `bar set` details list `{"type": "spacer"}` and say a spacer, like a separator, takes no other fields; "Every item but a separator or a spacer may have …".
- [x] Unit tests (`tests/unit/bar.test.ts`): `parseBarItems` accepts a spacer and drops extra keys; `barShown` false for spacers and separators only; `barText` spacer rules (between, runs, at the edges, spacers next to hidden items); `nextBarChange` ignores spacers.
- [x] Integration (`tests/integration/cli.test.ts`): `bar set` with `[text "build", spacer, text "ok"]` succeeds and `bar show` prints `build  ok`; a spacer-only bar shows `(empty)`.
- [x] E2E (`tests/e2e/session-bar.spec.ts`): `bar set` `text, spacer, text` → the last span's right edge within 2 px of the bar's content right edge; `A, spacer, mid, spacer, B` with equally wide `A` and `B` → `mid`'s centre within 2 px of the bar's content centre; the layout follows a window resize; screenshots in `test-results/screenshots/`.
- [x] `ARCHITECTURE.md`: the spacer item type, `barText`'s rule, the window's spacer layout, the tests added.

### Task 2: `{effort}` and `{spacer}` in the bar template (user-facing)
- [x] `src/core/bar-template.ts`: `'effort'` and `'spacer'` in `BAR_TEMPLATE_BLOCKS`; `effortBlock`: `statusLine.effort.level` (non-empty string after trim) → text `◔ low`, `◑ medium`, `◕ high`, `● xhigh`, `● max` (symbol by the lower-cased level), the level alone when unknown, tooltip `Reasoning effort: <level>`, the block's colour; no level → no data.
- [x] `readBlock` turns `{spacer}` into a spacer token; `{spacer|…}` is a red mistake (a spacer takes no colour).
- [x] `renderLine`: split at spacer tokens into segments; each segment drawn as a whole line is today (parts at `│`, dropping, one separator per dropped part); on a side touching a spacer the text always loses its spaces and a part left drawing nothing goes with its separator; the line's own start and end as today (a line without spacers draws as before); segments joined with one spacer item per `{spacer}`, spacers never dropped or merged.
- [x] Inside a kept part, a block with no data takes one adjacent space (the one before it, else the one after it).
- [x] `src/cli/bar-default.txt` comment block (lines unchanged in this task) documents `{effort}` (symbols, absent for a model without effort) and `{spacer}` (free width shared equally, a part boundary, shrinks first, no colour): `tests/unit/bar-template-file.test.ts` checks the default names every block.
- [x] Unit tests (`tests/unit/bar-template.test.ts`): the five levels, an unknown level (`turbo`), no `effort`, `{effort|blue}`, the tooltip; `{spacer}` → a spacer item; `Week {week} {spacer} {model}` without weekly data → spacer, `Opus`; `{spacer} │ {model}` without a plan-like block's data; `A │ B {spacer} C` without data for `B` → `A`, spacer, `C`; `A {spacer} B {spacer} C` without `B` → both spacers kept; leading and trailing spacers kept; text trimmed next to a spacer; a line without spacers unchanged (leading/trailing spaces kept as today); ` {model} {effort} ` without effort → ` Opus `, without model → ` ◕ high `; the `{bad}` expectation becomes `'Max 5x │ {bad?}'`; `{spacer|red}` is a red item; the cases table that must list every block of `BAR_TEMPLATE_BLOCKS` in order (around line 227) gains `{effort}` and `{spacer}`.
- [x] `src/cli/skill.md`: block table rows `{effort}` and `{spacer}`; the parts rule (spacers bound parts, text next to a spacer loses its spaces, spacers split the free width equally so a middle group is centred only between equally wide groups, `{spacer|…}` is a mistake, an empty block takes one adjacent space); the items list gains `{"type": "spacer"}` and "every item but a separator or a spacer may have …". `tests/unit/skill-bar.test.ts` passes: its expected block rows gain `effort` (example `◕ high`, the fixture gains `"effort": {"level": "high"}`); `{spacer}` is described outside the block-example table (or its row is excluded in the test), since it renders as no text.
- [x] `ARCHITECTURE.md`: the template's new blocks and the segment rule.

### Task 3: The new default line and the docs (user-facing)
- [x] `src/cli/bar-default.txt`: the lines `subscription|free: {spacer}{plan} │ {model} {effort} │ 5h {5h} │ Week {week}`, `extra: … │ extra {cost}`, `api|cloud: {spacer}{plan} │ {model} {effort} │ {cost}`.
- [x] Tests that show the default line updated: `DEFAULT_LINE` and per-plan cases in `tests/unit/bar-template.test.ts`, `tests/unit/cli.test.ts`, `tests/unit/skill-bar.test.ts`, `tests/integration/bar-report.test.ts` (one case with `effort.level: "high"` → `Opus ◕ high`, one without `effort` → the model alone), `tests/e2e/session-bar.spec.ts` (texts; the "left-aligned" check becomes "the line ends at the right edge"; in a narrow window the default line overflows, its first non-spacer span (`span:not(.bar-spacer)`, the plan) starts at the bar's left content edge (the spacer shrank to nothing) and the bar keeps `text-overflow: ellipsis`; screenshots).
- [x] `src/cli/skill.md`: the quoted default template; the sample status line JSONs gain `"effort": {"level": "high"}`; the examples of edits rebased on the new default ("Add the model's name" becomes plan left, model and effort between the plan and the limits, limits right); deleting `bar.txt` brings the new default back.
- [x] `README.md`: the `bar set` row lists `spacer` (and `time`), the example default line, the blocks list gains `{effort}` and `{spacer}`.
- [x] `ARCHITECTURE.md` (the default template, tests) and `AGENTS.md` (the plan link in the list of plans).
- [x] `npm run typecheck`, `npm test` and `npm run test:e2e` pass; look at the screenshots.

## Decisions

- Claude Code's status line JSON carries the level as `effort.level` (`low`, `medium`, `high`, `xhigh`, `max`), absent for a model without effort: `{effort}` reads it from there. Proposed by: main session. Why: Claude Code's statusline docs.
- `{spacer}` is written as a block; `{effort}` shows a symbol and the word (`◔ low`, `◑ medium`, `◕ high`, `● xhigh`, `● max`); the default line starts with a spacer (pushed right) and shows plan, model and effort, limits or cost; a spacer is a part boundary. Proposed by: user. Why: chosen in the specification talk.
- `mindal bar show` prints a spacer as two spaces between items; the effort tooltip is `Reasoning effort: <level>`. Proposed by: main session. Why: the user approved the specification with these.
- Spacers keep the line's inline layout and get their widths from JS measurement (not CSS flex). Proposed by: architect. Why: `text-overflow: ellipsis` does not apply to flex items; a flex line would lose the `…` at the right cut for every user of the default line.
- The template line is split at `{spacer}` into segments, each drawn as a whole line is today; spacers are never dropped or merged. Proposed by: architect. Why: a leading spacer must survive its empty segment, and no `│` or stray spaces may stand next to a spacer.
- Inside a kept part, a block with no data takes one adjacent space with it (in every template). Proposed by: architect. Why: ` {model} {effort} ` on a model without effort would otherwise draw a doubled gap in the default line.
- With template mistakes in front of a line that starts with a spacer, `withBarErrors` puts the spacer right after the errors (no `│`, no spaces). Proposed by: review. Why: every default line now starts with a spacer, so the `err │` before it would be common; first recorded as beyond the task by the architect.
- Text is trimmed only on a side that touches a spacer; a line's own start and end are treated as today. Proposed by: user agent. Why: a user's own `bar.txt` without spacers must draw as before.
- The skill and the template comment say spacers split the free width equally (a middle group is centred only between equally wide groups). Proposed by: user agent. Why: Claude must not promise a centred model when the groups differ in width.
- The rule "an empty block takes one adjacent space" also applies to users' own templates: an empty block inside a kept part leaves one space fewer than before. Proposed by: user agent (noted). Why: it only removes a doubled space; kept as part of the effort fix.
- The narrow-window E2E also checks that the default line's first span starts at the bar's left content edge. Proposed by: user agent. Why: it shows the requirement "spacers shrink to nothing first".
- Plan order: `withBarErrors`' spacer handling goes into Task 1, and the default template's comment block plus the block-table tests into Task 2, so each task's `npm test` passes. Proposed by: architect. Why: `partnerCut` stops typechecking with the new type; `bar-template-file.test.ts`, `skill-bar.test.ts` and `bar-template.test.ts` pin the block list.
- An empty block takes a space only where that space would double another or stand at the part's edge (the space before it when a space or the part's edge follows, else the space after it when the part's edge precedes); other blocks without data are looked past. Proposed by: coder (Task 2). Why: the plan's literal rule ("the space before it, else the one after it") turned `A │ {cost}{model} │ B` into `A │M │ B` and `x{cost} y` into `xy`; the plan's examples (` {model} {effort} `, `{plan} │ {cost} {bad}`) draw as specified.
- Trimming at an edge (a moved line edge or a side next to a spacer) looks past blocks without data and empty text up to the first thing drawn. Proposed by: coder (Task 2). Why: otherwise `{spacer} {effort} {model}` without effort would keep a space next to the spacer.
- `SessionBar.text()` reads the drawn spans and joins them with `barText`'s spacer rule (a shared helper in `src/core/bar.ts`), not `barText(items, now)`. Proposed by: review. Why: E2E tests must see what the window drew, not what the model says.
