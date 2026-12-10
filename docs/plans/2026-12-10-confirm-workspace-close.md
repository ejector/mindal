# Always confirm closing a workspace

## Specification

### Goal
Closing a workspace from the Mindal window always asks for confirmation, so a mis-click cannot remove it.

### Requirements
- `app.closeWorkspace` (the sidebar × and the context menu's Close Workspace) always asks first, also when the workspace has no sessions and when nothing runs in its sessions.
- The question for a workspace where nothing runs does not say a program is running: it says the workspace's sessions will be closed (or that it has no sessions).
- With programs running the question is as today. After Close is confirmed, programs the question did not name still ask again (unchanged).
- Closing a session, the CLI/agent `workspace.close` / `session.close`, and the no-dialog case (`confirmClose` unset) are unchanged. Closing the last session does not remove the workspace (as before).
- README, ARCHITECTURE.md and the close-confirm plan doc say that a workspace always asks and a session only while a program runs.

### Out of scope
Session close, the CLI, the dialog's look, the quit confirmation.

### Acceptance criteria
- Unit: a workspace with idle shells asks (Cancel keeps it, Close closes it); an empty workspace asks; the CLI still closes without asking.
- Unit: `closeWorkspaceQuestion` gives the idle/empty wording.
- E2E (`close-confirm.spec.ts`): × on a workspace with idle shells asks; Cancel keeps, Close closes.
- Docs updated; typecheck and unit tests pass.

## Architecture
- `src/main/lifecycle.ts`: `closeWorkspaceQuestion(workspace, running, sessionCount = running.length)`; empty `running` → detail `The workspace has no sessions.` (0), `Its session will be closed.` (1), `Its N sessions will be closed.` (N); non-empty as today.
- `src/main/bridge.ts` `closeWorkspace`: `named` starts as `null` (not asked yet); the "nothing new to ask" shortcut applies only when `named !== null`; pass `sessions.length` to the question. Rest (ask → 'gone', no confirmClose → close, re-check loop) unchanged. `closeSession`/`closeAfter` untouched. Update the now outdated comments (bridge.ts header and `closeWorkspace` docstring, `src/renderer/main.ts` `closeWorkspace` comment, `closeWorkspaceQuestion` "(not empty)" doc).
- Tests: bridge.test.ts (flip the idle case, add idle/empty confirm test; the CLI no-ask test exists), lifecycle.test.ts (new wording), e2e close-confirm.spec.ts (idle workspace asks).
- Docs: README paragraph, ARCHITECTURE.md (bridge close paragraph, sidebar context menu, E2E table row), this repo's close-confirm plan Decisions note.

### Project's user
A person using the Mindal terminal app who closes workspaces from the window. User-facing: yes.

## Tasks

### Task 1: Always ask before closing a workspace (user-facing)
- [x] Add the idle/empty wording to `closeWorkspaceQuestion` and unit-test it
- [x] Make `closeWorkspace` in bridge.ts ask at least once, keeping the re-check loop; update the outdated comments
- [x] Update bridge unit tests (idle workspace asks, empty workspace asks, CLI never asks)
- [x] Update the e2e close-confirm spec for an idle workspace

### Task 2: Docs
- [ ] Update README, ARCHITECTURE.md and docs/plans/2026-12-08-close-confirm.md (a workspace always asks)

## Decisions
- Not done: check the plural forms of "Its N sessions will be closed." beyond N = 1 and N > 1. Proposed by: user agent. Why: beyond the task.
