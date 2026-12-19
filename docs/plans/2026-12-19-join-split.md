# Join open sessions into a split

## Specification

### Goal
The user and agents show sessions that are already open side by side, by joining one into another's split, instead of only creating a new session in a split.

### Requirements
- Join: a session J joins a target session T of the same workspace. When T is in a split, J goes into that split right after T; when T is in none, a new split `[T, J]` is made. The widths of the split J joins become equal (as `--split-of` does).
- When J was in another split, it leaves it first: that split's other panes take its width in proportion, and a split left with one session ends (as `session unsplit`). Two splits are never merged: only J moves.
- J already in T's split: nothing changes, no error (moving panes inside a split is out of scope). J = T: `invalid_params`. J and T in different workspaces: `invalid_params` (splits across workspaces are out of scope). Exited sessions and sessions in a folded subtree can join and be joined (showing a split never unfolds rows, as today).
- A join changes only splits: the sidebar's row order, the tree (parents, owners), input locks, names and statuses stay as they are. Joined splits survive an app restart (splits are already saved).
- CLI: `mindal session join <session> --split-of <target> [--workspace W] [--json]` joins `<session>` into `<target>`'s split (`<session>`'s name resolved in `--workspace`; a `--split-of` name is resolved in the joined session's workspace); `--split-of` is required; `--json` prints the joined session with its `split` and `splitPlace`. It checks its arguments before connecting. Help text says what it does, as `session unsplit`'s does.
- Agent commands never move the window's selection (as today): a `session join` from the CLI changes what the window shows only when the selected session's split changes (the selected session is J or T, or a pane of the split J joins or leaves).
- Window: the sidebar's session context menu gets a submenu "Split With" that lists the other sessions of the row's workspace in sidebar order, leaving out those already in the row's session's split; picking session B joins B into the row's session A (B goes right after A), except when A is in no split and B is in one: then A joins B's split (A goes right after B), so a pick from a lone session's menu never breaks up an existing split. The window then selects A and shows A's split with A's pane focused. With no session to list, the submenu item is shown disabled.
- The skill (`src/cli/skill.md`) tells agents to join sessions only when the user wants to see them side by side (as for `--split-of`), never to rearrange the user's own splits unasked. The skill, README, `ARCHITECTURE.md` (CLI table, data flow) and `AGENTS.md` (plan link) describe the join.

### Out of scope
Top/bottom splits and grids, moving panes inside a split by drag (or reordering panes by a join), splits across workspaces, selecting several sidebar rows at once (multi-select), a keyboard shortcut or View menu item for the join.

### Acceptance criteria
- `mindal session join B --split-of A`, with A and B alone, makes a split `[A, B]` with equal widths; `session list --json` shows both with the same `split` and `splitPlace` 1 and 2.
- With A in split `[A, C]`, `mindal session join B --split-of A` gives `[A, B, C]` with equal widths; with B in split `[B, D]` before, that split ends and D's `split` becomes null.
- `session join A --split-of A` and a join across workspaces fail with an error and change nothing; `session join B --split-of A` with B already in A's split succeeds and changes nothing.
- In the window, right-click on session A → Split With → B shows A and B side by side with A focused and selected; the sidebar marks both as one split; the rows keep their order.
- In the window, with B in split `[B, C]` and A alone, right-click on A → Split With → B gives `[B, A, C]` with A focused and selected.
- `session join` from the CLI while the user looks at an unrelated session leaves the window's selection and view unchanged; joining into the selected session's split shows the new pane next to it at once.
- A joined split is still there after a relaunch.
- `npm run typecheck`, `npm test` and `npm run test:e2e` pass; README, skill, `ARCHITECTURE.md` and `AGENTS.md` describe the join.

## Architecture

### Project's user
- PROJECT_USER: a person who runs Claude Code and other agents in the Mindal desktop terminal (macOS, Windows, Linux), plus the agents in its sessions that call the `mindal` CLI and read the skill.
- USER_FACING: yes

### Base
Built on the branch `join-split` (worktree `.claude/worktrees/join-split`), which already holds the activity line, close with helpers and reopen features. The split design and its decisions are in `docs/plans/2026-12-12-splits.md`; this feature adds one operation over the same `Workspace.splits`.

### Model (`src/core/model.ts`)
- New `Model.joinSession(params)`: `{session, splitOf, workspace?}`. `session` is found as `unsplitSession` finds it (`findSession`: an ID, or a name in `workspace`); `splitOf` is resolved in the joined session's workspace with `sessionInWorkspace(ws, ref, 'splitOf')` (by ID or name; a session of another workspace is `invalid_params` with `foreignSessionMessage('splitOf', ref)`, an unknown name `not_found`). `splitOf` missing or empty: `invalid_params`.
  - The same session for both: `invalid_params` ("A session cannot join its own split").
  - Already in the target's split: returns the session, no events.
  - Otherwise: `dropFromSplit(ws, J)` (the old split shrinks in proportion, or ends with its ID retired), then the insert `createSession` uses for `splitOf` (right after T in T's split, or a new split `[T, J]` with a new `sp_` ID; sizes `equalSizes(n)`). The insert is factored out of `createSession` into a private `insertIntoSplit(ws, target, id)` that both call.
  - Then `syncSplitFields(ws)`: `session.updated` for every session whose `split` / `splitPlace` changed (J, T, members whose place shifted, the left-alone member of an ended split), then `workspace.updated` (which saves state). Nothing else of any session or of `ws.sessions` changes.
  - Returns a clone of J (with its new `split` / `splitPlace`).
- Doc comment beside `unsplitSession`'s.

### Dispatch (`src/core/core.ts`)
- `'session.join': (p) => model.joinSession(p)` next to `session.unsplit`. The agent API and the window both reach it (the window's `run()` calls core methods as it does for `session.unsplit`).

### CLI (`src/cli/main.ts`)
- New `COMMANDS` entry `session join <session> --split-of <s> [--workspace W] [--json]`, after `session unsplit`. Checks before connecting: `<session>` given, `--split-of` given and not empty (`UsageError` with the help). Params: `sessionRef(ctx)` plus `splitOf`. A `foreignSessionMessage('splitOf', ref)` error is turned into the `--split-of` wording as `session new` does. Output: nothing (`silent`) by default, the joined session as JSON with `--json` (as `session new --json` prints its session).
- Help text: joins an open session into the split of the `--split-of` session, right after it (a new split of the two when that session is in none), widths made equal; a session in another split leaves it (that split ends when one session is left); nothing changes when it is already in that split; the session's place in the sidebar, parent, owner and input lock stay; the window shows the change only when the selected session's split changes, and the selection and focus stay; `session unsplit` takes it out again.

### Window
- `src/renderer/context-menu.ts`: `sessionMenu(inSplit, splitWith)` gets the session's join choices: a `submenu` item "Split With" right after "Split Session", whose items are the candidates (`{id, name}` in sidebar order) as `item(SPLIT_WITH_PREFIX + id, name)`; with no candidate, the submenu is `enabled: false` (no items). `SPLIT_WITH_PREFIX = 'splitWith:'` and `splitWithPick(picked)` → session ID or null, like `claudePick`. The Claude Sessions submenu index (`base.length + …` in `sidebar.ts`) keeps working because it is computed from the returned base.
- Candidates, in a DOM-free function (`split-layout.ts`, `joinCandidates(sessions, splits, id)`): the sessions of the row's workspace in `Workspace.sessions` order, without the row's session and without the other members of its split. All sessions count, folded or exited ones too. The label is the session's name (names are unique in a workspace).
- `sidebar.ts`: the menu is built with the candidates; a pick of B on row A runs `actions.joinFromMenu(A, B)`. Which one moves is decided by a DOM-free `menuJoin(splits, a, b)` in `split-layout.ts`: `{session: a, splitOf: b}` when A is in no split and B is in one, else `{session: b, splitOf: a}`.
- `main.ts` `actions.joinFromMenu(a, b)`: `run('session.join', menuJoin(…))`; on success `state.select(a)` and `terminals.focus()` (the target's pane is the focused one, since the selected session is always the focused pane). The split itself reaches the state through the `workspace.updated` / `session.updated` events, as for `--split-of`; the terminal area shows the selected session's split from state (`panesFor`), so the view follows without new renderer rules. Errors are shown as other `run` errors are.
- A join from the CLI needs no window change: the view is derived from the selected session's split, and nothing moves the selection.

### Docs and skill
- `src/cli/skill.md` Splits section: `mindal session join <s> --split-of <t>` to show an already open session beside another (e.g. helpers already running); only when the user wants to see them side by side; never rearrange the user's splits unasked; the place and the leave-old-split rule; `--json` fields.
- README: the join in the Splits paragraph, the CLI table and the context menu item.
- `ARCHITECTURE.md`: CLI table row, `session.join` in the protocol / dispatch list, the context menu's Split With and the data flow of a join. `AGENTS.md`: link to this plan; `context-menu.ts`/`split-layout.ts` descriptions if they list their contents.
- `docs/plans/2026-12-12-splits.md` is history and stays unchanged; this plan notes that it now covers what that plan left out.

### Tests
- Unit `tests/unit/split-model.test.ts` (or a new `tests/unit/model-join.test.ts`): new split, join into a split right after the target with equal widths, leaving an old split (shrinks in proportion / ends, the left member's `split` null, its ID retired), already in the split (no events), self and foreign workspace errors, names resolved in the workspace, rows/parents/owners/locks unchanged, events (`session.updated` for each changed session, then `workspace.updated`), the state saved and loaded back (`exportState` / load).
- Unit `context-menu.test.ts` (Split With items, disabled with no candidates, `splitWithPick`) and `split-layout.test.ts` (`joinCandidates`, `menuJoin`).
- Integration `tests/integration/cli.test.ts`: `session join` text and `--json`, `--split-of` missing (usage error before connecting), self, foreign workspace, unknown name.
- E2E `tests/e2e/split.spec.ts`: right-click A → Split With → B shows `[A, B]`, A selected and focused, rows' order unchanged, split marks; with B in `[B, C]` and A alone, A → Split With → B gives `[B, A, C]` with A focused; CLI join of two unrelated sessions while another is selected leaves the view and selection unchanged; CLI join into the selected session's split shows the new pane at once; a joined split survives a relaunch (screenshots).
- Existing tests that expect the old session menu are updated to the new one, each keeping its purpose: the exact label lists (`tests/e2e/close-confirm.spec.ts`, `tests/e2e/split.spec.ts`), the `kind: 'item'` check of `sessionMenu` in `tests/unit/context-menu.test.ts`, and the key steps of specs that walk the session menu with the arrow keys (`claude-resume.spec.ts`, and `lock-status.spec.ts` / `session-tree.spec.ts` where they do): an enabled Split With row is one more key stop.

## Tasks

Each task: run `npm run typecheck` and `npm test` (and the E2E specs it adds or touches with `npx playwright test <spec>` after `npm run build`, looking at their screenshots), update `ARCHITECTURE.md` / `AGENTS.md` / the skill / README for what it changes, and commit its files by path (never `git add -A` / `commit -a`). All text in English.

### Task 1: Join in the Model and the dispatch
- [x] `Model.joinSession({session, splitOf, workspace?})` in `src/core/model.ts`: target resolved in the joined session's workspace (`sessionInWorkspace`), `invalid_params` for a missing `splitOf`, the same session or a session of another workspace; no change and no events when already in the target's split; otherwise leave the old split (`dropFromSplit`) and go right after the target (shared `insertIntoSplit`, also used by `createSession`), equal widths; `session.updated` for each session whose split fields changed, then `workspace.updated`; returns the joined session
- [x] `'session.join'` in `core.ts`'s dispatch
- [x] Unit tests: new split, join into a split right after the target with equal widths, leaving an old split (shrinks in proportion / ends, the left member's `split` null, its split ID never reused), already in the split (no events), self / foreign / unknown errors, names resolved in the workspace, rows, parents, owners and locks unchanged, events, saved and loaded back; a core-level test of `session.join` over `startCore`

### Task 2: `mindal session join` in the CLI (user-facing)
- [x] `COMMANDS` entry `session join <session> --split-of <s> [--workspace W] [--json]` after `session unsplit`: arguments checked before connecting, `--split-of` foreign-workspace error in the CLI's wording, silent by default, the joined session with `--json`; help text as the architecture says
- [x] CLI integration tests (`tests/integration/cli.test.ts`): text and `--json` output, a missing or empty `--split-of`, self, foreign workspace, unknown name, a no-op join
- [x] `ARCHITECTURE.md` CLI table and protocol list; README CLI table and Splits paragraph; `src/cli/skill.md` Splits section (when to join, the place, leaving an old split, `--json` fields)

### Task 3: Split With in the sidebar's context menu (user-facing)
- [x] `split-layout.ts`: `joinCandidates(sessions, splits, id)` (the workspace's other sessions in sidebar order, minus the members of the session's split) and `menuJoin(splits, a, b)` (A joins B's split when A is in none and B is in one, else B joins A's)
- [x] `context-menu.ts`: "Split With" submenu right after "Split Session" (`SPLIT_WITH_PREFIX`, `splitWithPick`), disabled with no candidates; `sidebar.ts` builds it and runs a pick; `main.ts` `actions.joinFromMenu(a, b)`: `session.join`, then select A and focus the terminal
- [x] Unit tests (`context-menu.test.ts`, `split-layout.test.ts`)
- [x] Existing tests that expect the old session menu updated, each keeping its purpose: label lists in `close-confirm.spec.ts` and `split.spec.ts`, the `kind: 'item'` check in `context-menu.test.ts`, the arrow-key steps in `claude-resume.spec.ts` (and `lock-status.spec.ts`, `session-tree.spec.ts` where they walk the session menu)
- [x] E2E in `tests/e2e/split.spec.ts` (screenshots): right-click A → Split With → B shows `[A, B]` with A selected and focused, rows in the same order, split marks; with B in `[B, C]` and A alone, A → Split With → B gives `[B, A, C]` with A focused; a CLI join of two sessions while another is selected leaves the selection and the view unchanged; a CLI join into the selected session's split shows the new pane at once; a joined split survives a relaunch
- [x] README (the context menu item), `ARCHITECTURE.md` (Split With, the data flow of a join), `AGENTS.md` (link to this plan, module descriptions of `context-menu.ts` / `split-layout.ts`, the split E2E notes)

### Task 4: Verify
- [x] The full `npm run typecheck`, `npm test` and `npm run test:e2e` pass; screenshots of the new E2E cases looked at

## Decisions

- Not done: a keyboard path to the join in the window (a shortcut or a View menu item); only the sidebar's context menu reaches it. Why: beyond the task; the specification leaves both out.
- A `session join` `--split-of` name is looked up in the joined session's own workspace, also when `<session>` is an ID and no `--workspace` is given. Why: the target must be in that workspace anyway, and `session new --split-of` looks its name up in the new session's workspace the same way.
- From the window, Split With on a session A in no split, picking B that is in a split, joins A into B's split right after B; in every other case the picked session B joins A's split right after A, and the window then selects and focuses A. Why: a pick from a lone session's menu must not pull B out of a split the user arranged, and the task says joining into a session already in a split adds to that split.
- `session join` puts the joined session right after the target and makes the widths of that split equal, as `--split-of` does; a session in another split leaves it, and two splits are never merged. Why: VS Code's Join Terminals moves the other terminals into the anchor's group and leaves their old groups; one rule for the CLI and the window.
- The window joins through a "Split With" submenu of the sidebar's session context menu; selecting several rows at once is not added. Why: the sidebar has no multi-select today, and adding it would change click, keyboard and drag behaviour that works; the submenu reuses the page-drawn popup's submenus.
- The CLI command is `mindal session join <session> --split-of <target>`. Why: `--split-of` already means "right after this session in its split" for `session new`.
- Not done: a join keeps the dragged widths of the split it joins. Why: beyond the task; widths become equal as with `--split-of`.
- Not done: the Split With list marks candidates that are in another split (e.g. their split number). Why: beyond the task.
- Not done: a Split With pick of a session an agent closed while the menu was open is skipped quietly (today it shows the core's not-found error). Why: beyond the task.
- A Split With pick counts as opening the right-clicked session: it is selected and focused, and a `blocked` / `done` status on it is reset as a click on its row resets it. Why: the user picked an action on that row and is shown it at once, as VS Code focuses the anchor terminal after Join Terminals.
