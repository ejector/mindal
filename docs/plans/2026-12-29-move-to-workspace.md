# Move a session to another workspace

## Specification

### Goal
Let a user and agents regroup running work: a session moves to another workspace, with its helpers, while its program keeps running.

### Requirements
- `mindal session move <s> --to-workspace <W>` moves the session to workspace `W` (ID or name). `--workspace` keeps its meaning (where the name `<s>` is looked up). At most one of `--to`, `--before`, `--after` may be added; without `--to-workspace` exactly one is still required and nothing about the move among siblings changes.
- Place: the moved session becomes a top-level session of `W`: last without a placement option, else at `--to N|last` among `W`'s top-level sessions, or before/after a top-level session of `W` (ID, or a name looked up in `W`). An anchor that exists but is not a top-level session of `W` (a child, or an ID of another workspace's session) is an error with exit 2; an unknown ID or a name not found in `W` is `not_found`, exit 3. Nothing moves then.
- `--to-workspace` naming the session's own workspace: without placement nothing changes (success); with placement it is the move among siblings.
- Children: all descendants move with it, keeping their tree, order and folds. A folded parent left behind without children is unfolded.
- The program keeps running: no restart, no new terminal; ID, folder (cwd), status, session bar, viewer, output, title, owner and input lock stay as they are. Pending `session wait`s go on.
- Split: a split whose panes all move goes along unchanged (same ID and widths). Otherwise every moved session leaves its split as with `session unsplit` (the others share its width, a split left with one session ends).
- Names: a name already used in `W` gets the first free `-2`, `-3` … (as a reopen does), for the session and each descendant; the move never fails because of a name. A new name avoids `W`'s names and those of the sessions moving with it. `--help` and the skill say so, and that after a move sessions are best given by ID (or by names re-read from `session list`).
- Window, drag and drop: a session row can be dropped on another workspace: on the workspace's own row (also of an empty workspace), which is highlighted, it goes last; on the upper/lower half of a top-level session's row, or the lower half of the last visible row of such a session's block, it goes before/after that session, with the line as today. Anything else shows "not allowed". Drops inside its own workspace work exactly as before, and the row of its own workspace is no target.
- Window, context menu: a session's menu gets a submenu `Move to Workspace`, right before `Close Session`, listing the other workspaces by name in sidebar order (disabled when there is none); a pick moves the session there, last.
- Window, selection: the selected session stays selected, its terminal stays shown and attached (no reload), and when the moved session (or a descendant) is the selected one, the selected workspace (where New Session goes) follows to `W`; another workspace picked in the sidebar stays picked. Otherwise selection does not change.
- `session list`: the session is listed under `W` with its `workspace`, `position`, `parent` (null for the moved one), `split` fields and possibly new `name`; `session move --json` prints the moved session with those and its `position`.
- `events`: `workspace.updated` for `W`, `session.updated` for each session that moved or changed (moved ones, sessions whose split fields changed, an unfolded old parent), then `workspace.updated` for the old workspace. `events --workspace <old>` tells of the departure by the old workspace's `workspace.updated` (its `sessions` no longer list it); `events --workspace <W>` gets the `session.updated` of the arrivals.
- `MINDAL_WORKSPACE_ID` in the running session keeps the workspace it started in (as agterm does; a restarted or reopened session gets the current one). So that nothing needs it:
  - `mindal session new` run inside a Mindal session may leave `--workspace` out: the workspace of the session that `--split-of` (else `--parent`) names by ID, else the calling session's current one. Outside a session `--workspace` stays required.
  - `session new --workspace "$MINDAL_WORKSPACE_ID" --split-of <ID>` or `--parent <ID>` (the skill's older recipe, already read by running agents) works after a move: when the given workspace is literally that variable's value and the named session (by ID) is now in another workspace, that session's workspace is used. These cases are errors otherwise; no command that works today changes. If the old workspace was closed it works too.
  - `session new --workspace <old ID>` without such a session still creates the session in the old workspace, at the top level: an explicit ID is obeyed. When the ID is literally the variable's value and the calling session is now in another workspace, one line on stderr says so (`Note: created in "default"; this session is now in "feature-x" (leave out --workspace to create it there)`); stdout stays the ID alone, `--json` output too. When that old workspace is closed, the `not_found` message carries the same hint.
  - A command that names a session by ID with a workspace it is no longer in stays `not_found` (exit 3), and the message says which workspace the session is in now.
  - The skill, `--help` and README no longer recommend the variable, and say it is the workspace the session started in; the skill gives the command that finds the current one (`mindal session list --json`, the `workspace` of the entry whose `id` is `$MINDAL_SESSION_ID`), also in its helper-level recipe.
- Closed sessions: a session closed after its move reopens in `W`. A closed session's entry stays with the workspace it was closed in, except that the closed helpers of a moved session (or of its descendants) go with it: they reopen under their parent in `W`, and closing the old workspace does not forget them. A helper that moved up a level when its parent closed alone, and was then moved to another workspace, stays there: the parent reopens in its own workspace without it.
- The move is saved: after a restart the session is in `W`, at its place.
- Docs updated in the same commits: `--help`, `src/cli/skill.md`, README, ARCHITECTURE, AGENTS.

### Out of scope
- Moving a session under a parent in another workspace, or out of its parent within its workspace.
- Moving several sessions in one command; moving to a new workspace created on the way; a keyboard shortcut.
- Changing a running program's environment or folder.
- Live sessions; anything of the viewer's keyboard focus (PR #44).

### Acceptance criteria
- Unit tests of the Model: placement (last, to, before, after, wrong anchors), block with children and folds, unfolding of the old parent, splits (whole split goes along; partial leaves), names of the whole block, owner/lock/ID/cwd/status/bar/viewer unchanged, own workspace, event order, closed helpers, save and load.
- Integration test through the CLI against run-core: a program running in the moved session keeps its PID and output; `session list`, `events`, a pending `session wait`, exit codes and messages for wrong uses.
- Integration test: after a move `session new` without `--workspace`, and the old `$MINDAL_WORKSPACE_ID` recipe with `--split-of`, make the helper in the current workspace, and the plain old recipe obeys the ID with the note on stderr.
- E2E on macOS: drag to another workspace's row, to an empty workspace, before/after a session there; the context submenu; the selected session stays shown and attached (attach count unchanged) and New Session goes to `W`; drags among siblings still work.
- `npm run typecheck`, `npm test`, `npm run test:e2e` pass.

## Architecture

### Project's user
A developer who works with agents in the Mindal terminal app (sidebar, context menu), and the agents in its sessions that drive it through the `mindal` CLI. User-facing: yes.

### Model (`src/core/model.ts`)
`moveSession(params)` gets an optional `toWorkspace` (ID or name). Absent, or the session's own workspace with a placement: the present code, unchanged. Own workspace without a placement: returns the session and its `position`, no events. Another workspace: `moveToWorkspace(s, from, to, params)`:
1. Works everything out first, so an error changes nothing. `block` = `from.sessions.slice(index, blockEnd)`. The place comes from the existing `moveTarget` over `[...top-level sessions of to, s.id]` with `to: 'last'` when none of `to`/`before`/`after` is given; its `resolve` finds the anchor with `sessionInWorkspace(to, ref, key)` and refuses one with a parent (`invalid_params`: `Session <name> (<id>) is not a top-level session of workspace <W>`). The index in `to.sessions` is that of the next top-level session after the place, else the end.
2. Splits: a split of `from` whose sessions are all in the block goes from `from.splits` to `to.splits` as it is; every other block member goes through `dropFromSplit(from, id)`.
3. Names: for each block session in tree order `uniqueAmong(names of to + the final names given so far + the names of the block's other sessions, name)`, which leaves a free name as it is.
4. `s.parent = null`; every block session's `workspace = to.id`; the IDs leave `from.sessions` and go into `to.sessions` as one block. Owner, lock, folds and all else stay.
5. Closed entries: an entry whose top session's `parent` is a moved session (or a session of an entry taken along, until nothing changes) gets `workspace = to.id` on all its sessions.
6. The old parent, folded and now without children, is unfolded (as `finishClose`).
7. `syncSplitFields` on both, then events: `workspace.updated` (to), `session.updated` for the block in tree order, then for the others that changed in `from` (split fields, the unfolded parent; once each), `workspace.updated` (from).
Returns the session with its display `position` in `to`.

Why the target's `workspace.updated` comes first: with the window's rule below, every state between two events shows the row exactly once.

`findSession`: the `not_found` for an ID with a workspace it is not in names the current one: `Session s_x is not in workspace A: it is in B (ws_b)`.

### API
`session.move {session, workspace?, toWorkspace?, to? | before? | after?}`; the handler in `core.ts` passes params on already. `events` and its filter in `api-server.ts` need no change; nor do `persistence.ts` (every event schedules a save), `session-host.ts` and `attention.ts` (they go by session ID and read the workspace when they need it). `bridge.ts`: a session menu's Claude command (`claudePlacement`) looks up the running programs first, so it creates its new session in the workspace the session is in after that lookup; the folder stays the one read at the start.

### Window
- `state.ts`: `sessionsOf(ws)` leaves out a listed session whose `workspace` is another one; a pane counts as known when its session is known in any workspace (so a split that moves whole never shrinks to one pane between events); `session.updated` that gives the selected session another workspace makes that one the selected workspace when the old one was.
- `drag-order.ts`: `planDrop` for a session over another workspace: siblings are that workspace's top-level sessions, same rows and halves as now; over another workspace's row: `{into: true, anchor: workspace}`. `DropPlan` gets `workspace?` (the target when it is another one) and `into?`.
- `sidebar.ts`: `planFor` lets a session drag hover a `.workspace-row` (not the whole group); `into` marks the workspace's group with `drop-into` (styles.css: the row outlined/tinted with the accent). Drop calls `moveSession(id, anchor, after, workspace?)` or `moveSessionToWorkspace(id, workspace)`; `main.ts` sends `session.move`.
- `context-menu.ts`: `sessionMenu(inSplit, splitWith, workspaces)` adds the `Move to Workspace` submenu before `Close Session`; item ids `moveTo:<workspace id>`, `moveToPick()`.

### CLI (`src/cli/main.ts`)
- `session move`: `--to-workspace <W>`, placement optional with it; help rewritten. Prints nothing, `--json` the session.
- `session new`: `--workspace` no longer `required` in the table; `newSessionWorkspace(ctx, …)` picks the workspace. With none given, or one given literally as `$MINDAL_WORKSPACE_ID`: a `--split-of` (else `--parent`) that is the ID of a live session → that session's workspace. Otherwise none given → that of `$MINDAL_SESSION_ID` (`session.get`; usage error `Missing option --workspace <W>` outside a session); given → as given, and when it is the variable's value while the calling session is elsewhere, the note on stderr after the creation, or the hint added to the `not_found` of a closed workspace (`Context` gets a `warn` that writes one stderr line). Outside a session everything is as before.
- `skill.md`: moves between workspaces, `session new` without `--workspace` in the recipes that used the variable, what the variable is.

### Data flow
Drop / menu pick / CLI → `session.move` → `Model.moveSession` → events → the window's state, state save, event subscribers. The PTY and the terminal attachment are keyed by session ID and see nothing of it.

### Files
Changed: `src/core/model.ts`, `src/cli/main.ts`, `src/cli/skill.md`, `src/main/bridge.ts`, `src/renderer/{state,drag-order,sidebar,context-menu,main}.ts`, `src/renderer/styles.css`, their unit tests, `tests/integration/{cli,api-server}.test.ts`, `tests/e2e/{reorder,close-confirm,split}.spec.ts`, README, ARCHITECTURE, AGENTS. New: `tests/unit/model-move.test.ts`, `tests/e2e/move-workspace.spec.ts`.

### Likely conflicts
- PR #44 (`viewer-keyboard`, the viewer's keyboard focus): none left, `main` (6e869d0) with it is this branch's base.
- The features built in parallel: AGENTS, ARCHITECTURE, README (lists and tables), `src/cli/main.ts` and `skill.md` (new commands), `src/renderer/main.ts`. Edits here stay local.

## Tasks

### Task 1: Move a session to another workspace in the Model and the CLI (user-facing)
- [x] `src/core/model.ts`: `moveSession` with `toWorkspace` as in Architecture / Model (place, block, splits, names, parent, closed entries, unfolding, event order); the `not_found` message that names the session's current workspace.
- [x] `src/renderer/state.ts`: a session shows only under its own workspace, a split's pane counts as present when its session is known in any workspace (a split moved whole stays shown, with either pane selected), the selected workspace follows the selected session; unit tests in `renderer-state.test.ts` that replay the Model's real events of a move one by one and check after each one that every session is listed exactly once, the selection stays, and the shown panes never shrink for a split moved whole.
- [x] `src/cli/main.ts`: `session move --to-workspace <W>` with optional placement, its help; usage errors before connecting (several placements; none without `--to-workspace`; an empty value).
- [x] New `tests/unit/model-move.test.ts`: every Model criterion of the specification, including an error that leaves the state unchanged, `exportState` → `parseSavedState` → `load`, reopen of a closed helper after its parent moved (also after the old workspace closed, and after a save and load: every session of the entry carries the new workspace), of a session closed after its move, and of a parent whose moved-up helper has moved to another workspace (the helper stays there).
- [x] Integration tests (`cli.test.ts`, `api-server.test.ts`): a running program keeps its PID and prints on after the move, a pending `session wait` ends as usual, `session list`, `events` with and without `--workspace`, `--json`, exit codes and messages.
- [x] Docs of this task: README and ARCHITECTURE CLI tables and the Model part of ARCHITECTURE, `skill.md` and `--help` (move; a taken name gets `-2`, descendants too, so use IDs after a move; exit codes of a wrong anchor; what the old workspace's events show); the README sentence on helpers that move back under a reopened parent.

### Task 2: Commands that relied on MINDAL_WORKSPACE_ID (user-facing)
- [x] `src/cli/main.ts`: `session new` without `--workspace` inside a session, and the old recipe (`--workspace "$MINDAL_WORKSPACE_ID"` with `--split-of` / `--parent` by ID) after a move, and the stderr note and hint for the plain old recipe, as in Architecture / CLI; help text.
- [x] Unit and integration tests: no `--workspace` before and after a move; outside a session still a usage error (exit 2); the old recipe after a move and after the old workspace closed; another explicit workspace, and the variable's value without such a session, are obeyed as today, the latter with the note on stderr (stdout only the ID; with `--json` only the JSON) or the hint when that workspace is closed; `--split-of` / `--parent` by ID without `--workspace` for a session of another workspace.
- [x] `skill.md`: recipes without the variable; what it holds after a move and how to find the current workspace (also in the helper-level recipe); when to move a session (its own ones, or when asked). README and ARCHITECTURE: the variable's meaning, `session new`'s row.

### Task 3: Move to Workspace in the sidebar: context menu and drag and drop (user-facing)
- [x] `context-menu.ts`, `sidebar.ts`, `main.ts`: the `Move to Workspace` submenu; unit tests; the menu label lists in `close-confirm.spec.ts` and `split.spec.ts`.
- [x] `drag-order.ts`, `sidebar.ts`, `main.ts`, `styles.css`: drops on another workspace's row and beside its top-level sessions; unit tests of `planDrop` (all halves, blocks, folded blocks, empty workspace, own workspace's row, siblings unchanged).
- [x] `tests/e2e/reorder.spec.ts`: the test that dropped on another workspace expects the new behaviour. New `tests/e2e/move-workspace.spec.ts`: drop on a workspace's row (also an empty one), before and after a session there with the marker visible and a screenshot, a session with children, the submenu, the selected session (terminal shown, attach count unchanged, typing goes on, New Session goes to the new workspace), a split whose pane leaves, a relaunch that keeps the place.
- [x] README, ARCHITECTURE (drag and drop, context menu) and AGENTS (plan link, the new E2E file, test notes).
- [x] `npm run typecheck`, `npm test`, the whole `npm run test:e2e` (build first, tests through the lock script); look at the screenshots.

## Decisions
- A moved session arrives at the top level of the target workspace, last by default. Why: agterm's `session move <workspace>` appends; its old parent is not in the new workspace, and `--before`/`--after`/`--to` and a drop position cover the other places.
- The target needs `--to-workspace`; an anchor in another workspace alone stays an error, unlike agterm, where the anchor's workspace decides. Why: `--workspace` already means where the name `<s>` is looked up, and a mistaken anchor ID must not move a session across workspaces.
- Descendants move along with their tree and folds. Why: as in a move among siblings, and as agterm's companions.
- A split goes along only when all its panes move; otherwise the moved sessions leave it as by `session unsplit`. Why: a split belongs to one workspace, and breaking up a split nobody left would lose the layout for nothing.
- A taken name gets `-2`, `-3` … instead of an error. Why: most workspaces have a session `shell`, so a refusal would make most drags fail; a reopen names sessions the same way. A new name also avoids the names of the sessions moving along, so one rename does not cause the next.
- Owner and input lock stay. Why: a move changes the place, not who works in the session.
- `MINDAL_WORKSPACE_ID` is not rewritten and keeps the workspace the session started in, as in agterm. Why: a running program's environment cannot change. Instead `session new` no longer needs it inside a session.
- An explicit `--workspace` equal to the old ID is obeyed, with a note on stderr. Why: it may be meant; silently creating the session elsewhere would be worse than a helper in the named workspace. Only with `--split-of`/`--parent` naming a session elsewhere by ID, which was always an error, does that session's workspace win.
- `events` gets no new event, and the target's `workspace.updated` goes out before the `session.updated` of the moved sessions. Why: with the window's rule that a session shows only under its own workspace, each row is then shown exactly once after every event.
- Closed helpers of a moved session go with it; other closed sessions stay with the workspace they were closed in. Why: a reopened helper belongs under its parent (agterm brings a companion back under its parent), and an entry must not vanish when the old workspace closes.
- In the window a drop on another workspace's own row puts the session last there, with the row highlighted. Why: that row is the only target an empty workspace has, and VS Code's explorer drops into a folder's row the same way.
- The branch is rebased onto `main` (6e869d0, version 0.3.0 with PR #44) between the last task and the final review, without conflicts. Why: the branch is not published, and its commits are then checked together with the viewer's keyboard focus.
- Not verified on Linux and Windows: dragging across workspaces, the submenu and the CLI on the real systems. Why: only macOS can be tried here; the code has no OS-specific part, and CI runs the unit, integration and E2E tests there once the branch is pushed.
- Not done: a sentence in the README and the skill that a split helper beside a moved session stays behind and can be moved too, then joined. Why: beyond the task.
- Not done: a hint about `--to-workspace` in the error of `session move <s> --workspace <other>`. Why: beyond the task.
- The note for an old `--workspace "$MINDAL_WORKSPACE_ID"` is left out when `--split-of` or `--parent` names a session of that old workspace by ID. Why: that session decides the workspace, so leaving `--workspace` out would create the session in the same place and the note's advice would be wrong.
- `session new` without `--workspace` from a session that is closed (its program still running) is the usage error of a missing `--workspace`, naming the closed session. Why: there is no current workspace to take, as outside a session.
- With `--split-of` or `--parent` given by name, the note and the hint about an old `--workspace "$MINDAL_WORKSPACE_ID"` say where the calling session is now, without "(leave out --workspace to create it there)". Why: without `--workspace` the name would be looked up in another workspace, so the advice would be wrong.
