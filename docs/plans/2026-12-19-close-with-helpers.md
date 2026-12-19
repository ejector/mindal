# Close with helpers

## Specification

### Goal
Let the user close a session together with its helpers (the sessions under it in the sidebar
tree, at any depth) in one step, and let agents do the same through the CLI, instead of the
helpers always moving up a level.

### Requirements
- A session's helpers are its descendants in the sidebar tree (by `parent`, as `session list
  --json` shows it), at any depth, folded or not; split helpers placed under it count, sessions
  it merely owns elsewhere do not.
- Closing a session that has helpers from the window (its `×`, the Close Session shortcut and
  app menu item, the sidebar's context menu) asks first, also when nothing runs in it. One
  message box: message `Close session "<name>"?`, detail `This session has 3 helper sessions.
  Close them too?` (one helper: `This session has 1 helper session. Close it too?`), followed,
  when programs run in the session or its helpers, by the running programs (worded as the
  workspace close question words them). Buttons: `Close All` (the default, Enter), `Close Only
  This Session`, `Cancel` (Esc). No second question follows.
- `Close All` closes the session and its whole subtree; the selection moves to a session
  outside it.
- `Close Only This Session` closes the session alone: its children move up a level and keep
  their place, exactly as a close does today.
- `Cancel` keeps everything; the focus goes back where it was (as today).
- A session without helpers closes exactly as today (asks Close / Cancel only while a program
  runs in it); closing a workspace is unchanged.
- The CLI's `mindal session close <s>` is unchanged without options (children move up, never
  asks, prints nothing) and gets `--with-helpers`: the session and all its helpers close, without
  a question, printing nothing; on a session without helpers it closes that session alone (no
  error). The agent API's `session.close` takes `withHelpers: true` for the same.
- The rules of today's close question still hold: an agent closing the session while the
  question is open takes the question away; one question at a time per window;
  `MINDAL_TEST_AUTO_CONFIRM=1` answers with the default button.
- Docs: README (the window question, its default button, the CLI table), the CLI help,
  `ARCHITECTURE.md`, the skill (`src/cli/skill.md`: `--with-helpers` to close a child together
  with that child's own helpers). Sentences that become wrong are reworded, not left beside the
  new text: README's "Closing a session keeps its children: they move up one level, in place"
  (now only with `Close Only This Session` or a plain `session close`), README's "asks only when a
  program other than the shell runs in it" (a session with helpers always asks), the skill's
  "no session closes with the one that made it" (a split helper under a session closes with it
  on `Close All` / `--with-helpers`), the skill's "Close only the sessions you created" (with
  `--with-helpers`, together with their own helpers). README and skill say that a split helper opened off a
  session itself sits beside it, so it is not one of its helpers and does not close with it.

### Out of scope
A marker on a folded row naming the helper that waits; closing a workspace (unchanged);
reopening closed sessions (feature 3); a `--json` list of the closed sessions.

### Acceptance criteria
- Unit: the Model closes a whole subtree with `withHelpers` (a `session.closed` for every closed
  session, splits updated, one `workspace.updated`, sessions outside it unchanged) and without
  it moves children up as before; a non-boolean `withHelpers` is refused.
- Unit: the renderer's selection after a subtree close is a session outside the subtree.
- Unit: the question's texts and buttons (one and several helpers, with and without running
  programs).
- Unit: the bridge asks the three-button question for a session with helpers, also when idle;
  each answer does what it says; a session without helpers keeps today's behaviour.
- E2E: a session with a child and a grandchild, closed by `×`, the context menu and the
  shortcut: the question shows the count and the three buttons; `Cancel` keeps all three;
  `Close Only This Session` closes it and the child moves up; `Close All` closes all three.
- Integration: `mindal session close <s> --with-helpers` closes the subtree without a question;
  without the option the children move up; on a session without helpers it closes that session;
  the help lists the option.

## Architecture

### Overview
One new Model operation, reached two ways: `session.close` takes `withHelpers: true` and then
removes the session's whole subtree in one step. The CLI passes it for `session close
--with-helpers`; the window's bridge passes it when the user answers `Close All`. The window's
close of a session with helpers asks one three-button question; everything else about closing
stays as it is.

### Model (`src/core/model.ts`, host-free)
- `closeSession(params)`: `{session, workspace?, withHelpers?}`. `withHelpers` must be a boolean
  when given (`invalid_params` otherwise). Absent or false → today's `removeSession(id, true)`
  (children move up). True → `removeSubtree(id)`; the reply is the closed session, as today.
- `removeSubtree(id)`: the session's block in `ws.sessions` (it and its descendants, a pre-order
  slice: `blockEnd`) is removed in reverse order (the deepest and last rows first, the session
  itself last), each with the per-session bookkeeping `removeSession` does today (maps cleared,
  `retired`, dropped from its split, `session.closed`), moved into a shared private helper so
  both paths stay the same. Nothing moves up (every child closes too). After the last one:
  split fields synced once, `session.updated` for every surviving session whose split fields
  changed, the session's parent unfolded when it is folded and has no children left
  (`session.updated`), then one `workspace.updated`.
- Why reverse order: the renderer moves its selection at each `session.closed`
  (`state.ts removeSession`); closing the deepest/last rows first and the session last leaves
  the selection on a session outside the subtree (the row after the block, else the one before),
  also when the selection was a helper or a pane of a split made of the subtree's sessions.
- `descendants(id): SessionId[]` (public, read-only): the session's descendants in tree order,
  used by the bridge to count helpers and check their programs.

### Agent API and CLI (`src/core/types.ts` / `protocol.ts` if params are typed there, `src/cli/main.ts`)
- `session.close` params gain `withHelpers?: boolean`.
- `mindal session close <s> [--workspace <W>] [--with-helpers]`: `--with-helpers` sends
  `withHelpers: true`. Help text: without it, the session's helpers (child sessions) stay and move
  up a level; with it, the session and all its helpers at any depth close. It never asks; prints
  nothing, as today.

### Window (`src/main/lifecycle.ts`, `src/main/bridge.ts`, `src/main/index.ts`, `src/main/ipc.ts`)
- `CloseQuestion` gains `buttons: string[]` (the existing questions: `['Close', 'Cancel']`). The
  first button is the default (Enter), the last is Cancel (Esc).
- `confirmClose(question, signal)` resolves with the index of the chosen button (was a
  boolean). `index.ts` passes `buttons`, `defaultId: 0`, `cancelId: buttons.length - 1` to
  `dialog.showMessageBox`, with `noLink: true` (Windows shows custom labels as plain buttons,
  not command links); `MINDAL_TEST_AUTO_CONFIRM=1` answers 0 (the default button). A bridge
  without `confirmClose` (unit tests) answers the default button too.
- `closeHelpersQuestion(session, helpers, running)` in `lifecycle.ts`:
  - message `Close session "<name>"?`
  - detail `This session has 3 helper sessions. Close them too?` (one: `This session has 1
    helper session. Close it too?`), followed, when programs run in the session or its
    helpers, by a blank line and the running-programs line as `closeWorkspaceQuestion` words it
    (`"claude" is still running in session "agent".` / `Programs are still running in 2
    sessions: "agent" (claude), "build" (npm).` / unknown names as there).
  - buttons `['Close All', 'Close Only This Session', 'Cancel']`.
- `Bridge.closeSession`:
  - no descendants → today's path unchanged (asks Close/Cancel only while a program runs in it);
  - with descendants → `runningPrograms` over the session and its descendants, one question
    (always asked, also when nothing runs), then `Close All` → `session.close {session,
    withHelpers: true}`, `Close Only This Session` → `session.close {session}`, `Cancel` →
    `{closed: false}`.
  - `ask()` returns the chosen button's index (or `keep` / `gone` as today), so the rest of the
    rules stay: one question at a time per window, an agent's close of the session takes the
    question away (`{closed: true}`), a `not_found` from the close counts as closed. The subtree
    closed is the one at answer time (helpers added or closed meanwhile included or skipped).
- The renderer needs no change: every window close (×, shortcut, app menu item, page menu item,
  context menu) already ends in `app.closeSession`, and `{closed: false}` already restores the
  focus.

### Docs
`README.md` (window close with helpers and its default button; the tree paragraph's "Closing a
session keeps its children" and the close paragraph's "asks only when a program … runs" reworded;
the CLI table's `session close`), `ARCHITECTURE.md` (close flow, Model close, CLI table),
`src/cli/skill.md` (`session close <s> --with-helpers` to close a child together with that
child's own helpers; the Splits section's "no session closes with the one that made it"
reworded; "Close only the sessions you created" reworded: with `--with-helpers`, together with
their own helpers; a split helper opened off a session sits beside it and does not close with it),
`AGENTS.md` (the plan link), the plan's `## Decisions`.

### Tests
- Unit (`tests/unit/model.test.ts`, `split-model.test.ts`): subtree close (events order, all
  descendants gone, other parents unchanged, folded parent unfolded, splits made of subtree
  sessions and mixed ones, one `workspace.updated`), `withHelpers` not a boolean refused, plain
  close unchanged.
- Unit (`renderer-state.test.ts`): the selection after a subtree close lands outside it (the
  session selected, a helper selected, the subtree last in the list, a split of subtree panes).
- Unit (`lifecycle` tests): `closeHelpersQuestion` texts and buttons.
- Unit (`bridge.test.ts`): three answers; idle session with helpers still asks; no helpers keeps
  today's behaviour; agent closes the session meanwhile; existing fakes return indices.
- Integration (`tests/integration/cli.test.ts`): `session close --with-helpers` closes the
  subtree, without it children move up, on a session without helpers it exits 0, prints nothing
  and closes only that session, help lists the option.
- E2E (`tests/e2e/close-confirm.spec.ts`): a parent with a child and a grandchild (made with
  `mindal session new` and `MINDAL_SESSION_ID`), closed by ×, the context menu and the shortcut;
  the stubbed `showMessageBox` records message, detail and buttons; Cancel keeps all, `Close Only
  This Session` closes the parent and the child moves up, `Close All` closes all three; a
  screenshot of the sidebar after each.

### Files
- Change: `src/core/model.ts`, `src/core/types.ts` (if `session.close` params are typed),
  `src/cli/main.ts`, `src/main/lifecycle.ts`, `src/main/bridge.ts`, `src/main/index.ts`,
  `src/main/ipc.ts`, `README.md`, `ARCHITECTURE.md`, `AGENTS.md`, `src/cli/skill.md`, tests above.

### Project's user
- PROJECT_USER: a person using the Mindal window (sidebar plus terminals) to work with agents,
  and the agent or person running `mindal session close` in a terminal.
- USER_FACING: yes

## Tasks

### Task 1: Close a session with its helpers through the CLI (user-facing)
- [x] `src/core/model.ts`: `closeSession` takes `withHelpers` (a boolean when given, else `invalid_params`); true removes the session's block (it and its descendants) in reverse order, the session last, with the per-session bookkeeping shared with `removeSession` (maps cleared, `retired`, dropped from its split, `session.closed` each); then split fields synced once, `session.updated` for surviving sessions whose split fields changed, the session's folded parent unfolded when left without children, one `workspace.updated`; nothing moves up. False or absent: unchanged. Public `descendants(id)` in tree order
- [x] `session.close` params typed with `withHelpers?: boolean` where the protocol types its params (it types none: the Model checks `withHelpers`, `ARCHITECTURE.md` documents it)
- [x] `src/cli/main.ts`: `session close <s> [--with-helpers]` sends `withHelpers: true`; help says that without it the session's helpers (its child sessions in the sidebar tree) stay and move up a level, with it the session and all its helpers at any depth close, a split helper opened off the session itself sits beside it and is not closed, it never asks and prints nothing
- [x] Unit tests (`tests/unit/model.test.ts`, `tests/unit/split-model.test.ts`): subtree close (a `session.closed` per session, deepest/last first and the session last, all descendants gone, sessions outside unchanged, a folded parent unfolded, a split made only of subtree sessions ended, a mixed split keeping its other panes with proportional widths, one `workspace.updated`), `withHelpers` on a session without children, non-boolean `withHelpers` refused, plain close still moves children up
- [x] Unit test (`tests/unit/renderer-state.test.ts`): after a subtree close the selection is a session outside the subtree (the closed session selected, a helper selected, the subtree at the end of the list, a split whose panes are subtree sessions)
- [x] Integration (`tests/integration/cli.test.ts`): `mindal session close <s> --with-helpers` closes the subtree (a child and a grandchild) with no output; without the option the children move up; on a session without helpers it closes that session; `session close --help` lists the option
- [x] Docs: `README.md` (the CLI table's `session close`; the tree paragraph's "Closing a session keeps its children" reworded: only a plain close moves them up; a split helper opened off a session sits beside it and does not close with it (`--with-helpers`, `Close All`)), `src/cli/skill.md` (`mindal session close <s> --with-helpers` to close a child together with that child's own helpers; the Splits section's "no session closes with the one that made it" reworded; "Close only the sessions you created" reworded: with `--with-helpers`, together with their own helpers; a split helper opened off a session sits beside it and does not close with it), `ARCHITECTURE.md` (the Model's close, the CLI table); skill tests still pass

### Task 2: Ask whether to close the helpers when closing from the window (user-facing)
- [x] `src/main/lifecycle.ts`: `CloseQuestion` gains `buttons` (existing questions `['Close', 'Cancel']`); `closeHelpersQuestion(session, helpers, running)`: message `Close session "<name>"?`, detail `This session has N helper sessions. Close them too?` (`1 helper session` / `Close it too?`), then, when programs run, a blank line and the running-programs line worded as `closeWorkspaceQuestion` words it; buttons `['Close All', 'Close Only This Session', 'Cancel']`; unit tests for the texts and buttons
- [x] `src/main/bridge.ts`: `confirmClose(question, signal)` resolves with the chosen button's index; without `confirmClose` the default button (0); `closeSession` with descendants checks programs over the session and its descendants, always asks the three-button question, `Close All` → `session.close {withHelpers: true}`, `Close Only This Session` → plain `session.close`, `Cancel` → `{closed: false}`; without descendants unchanged; one question at a time, an agent's close of the session takes the question away (`{closed: true}`), `not_found` counts as closed
- [x] `src/main/index.ts` / `src/main/ipc.ts`: the message box gets `buttons`, `defaultId: 0`, `cancelId: buttons.length - 1`, `noLink: true`, and returns `response`; `MINDAL_TEST_AUTO_CONFIRM=1` answers 0
- [x] Unit tests (`tests/unit/bridge.test.ts`): existing fakes return indices; a session with helpers asks also when idle; each of the three answers; programs in helpers named; no helpers keeps today's behaviour; an agent closing the session while asked; a second close while asked returns `{closed: false}`
- [x] E2E (`tests/e2e/close-confirm.spec.ts`): a parent with a child and a grandchild (made with `mindal session new` and `MINDAL_SESSION_ID` of the parent); closing the parent by `×`, by the context menu's `Close Session` and by the shortcut each asks (the stubbed `dialog.showMessageBox` records message, detail and buttons: the count and the three buttons); `Cancel` keeps all three; `Close Only This Session` closes the parent and the child moves up with the grandchild under it; `Close All` closes the whole subtree and the selection is a session outside it; screenshots of the sidebar before and after; existing close E2E unchanged
- [x] Docs: `README.md` (closing a session with helpers asks, the three buttons, `Close All` the default, Esc cancels; "asks only when a program … runs" reworded), `ARCHITECTURE.md` (the close flow), `AGENTS.md` (this plan's link in the plan list)

### Task 3: Verify everything
- [x] `npm run typecheck`, `npm test`, `npm run test:e2e` pass; look at the screenshots in `test-results/screenshots/` (the sidebar before and after the closes)

## Decisions

- A session's helpers are its descendants in the sidebar tree by `parent`, at any depth, folded or not; sessions it only owns elsewhere are not, and a split helper opened off the session itself sits beside it (a sibling), so it is not one of its helpers and stays open. Why: the sidebar tree is what the user sees under the session; the docs say so for the split case.
- One message box for a session with helpers, also when nothing runs in it: the helper count and, when programs run in the session or its helpers, the running programs, worded as the workspace question; no second question. Why: two dialogs in a row for one close would be confusing; the choice needs the question even for an idle shell.
- Buttons `Close All` (default, Enter), `Close Only This Session`, `Cancel` (Esc). Why: agterm closes a session's companions with it, and today's close question already makes Close the default, as VS Code's question before killing a terminal's process does.
- Declined: a non-destructive default button (proposed so that an Enter slip cannot close a tree). Why: Esc cancels, the default follows agterm and today's close question, and the README names the default.
- The message box sets `noLink: true`. Why: on Windows Electron shows custom labels such as `Close All` as command links otherwise.
- `MINDAL_TEST_AUTO_CONFIRM=1`, and a bridge without `confirmClose`, answer the default button (`Close All`). Why: the variable means "confirm" for tests; no existing test closes a session with children from the window.
- The CLI's `session close` keeps its default (children move up) and gets `--with-helpers` (API `session.close {withHelpers: true}`); it never asks and prints nothing; on a session without helpers it closes that session alone. Why: agents and tests rely on today's default; "helpers" is the task's and the skill's word, so the window and the CLI match.
- The subtree close is one Model operation: the block is removed in reverse order (deepest and last rows first, the session itself last), one `workspace.updated` at the end. Why: the window and the CLI call the same operation; the renderer moves its selection at each `session.closed`, and this order leaves it outside the subtree.
- `Close All` closes the subtree as it is when the user answers (helpers added or closed meanwhile included or skipped); no second check. Why: a helper made meanwhile is still a helper of the session the user chose to close with its helpers.
- The skill's sentences "Close only the sessions you created" and "no session closes with the one that made it", and the README's "Closing a session keeps its children" and "asks only when a program … runs", are reworded. Why: the new behaviour would contradict them.
- `confirmClose` resolves with the chosen button's index; an answer outside the question's buttons, like the last one, counts as Cancel. Why: the same contract serves the two-button and the three-button questions, and a stray answer never closes anything.
- Not done: run-core failed with `listen EACCES … mindal.sock` when `MINDAL_DATA_DIR` did not exist yet (seen once in a sandboxed trial; it started when the folder existed). Why: beyond the task, not caused by this change.
- Not done: during a subtree close the window's selection can stop for a moment on sessions of the subtree that close next (a closed row's parent, its neighbour pane) before it settles outside it, each shown and attached briefly; only documented. Why: the renderer gets the events one IPC message at a time and cannot tell one close's batch, and holding its updates would change the timing of every Model event (review, low).
