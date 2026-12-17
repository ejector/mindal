# Split-of placement: an agent's split lands as the window's

## Specification

### Goal
A session an agent opens in a split lands in the sidebar, and belongs to the session it lands
under, exactly as if the user had split that session in the window, so a split looks and
behaves the same whoever made it.

### Requirements
- `session.create {splitOf: X}` without `parent`/`top` (the CLI's `session new --split-of X`
  without `--parent`/`--top`, and any API call) places the new session as the window's Split
  Session (Cmd+\) does: X's parent (null for a top-level X), right after X's block (X and its
  descendants); never under the calling session by default. The Model decides.
- Such a session is owned by the session it lands under (its parent), or by the user when it is
  top-level, not by the calling agent; its input is locked iff its owner is not the user.
- `--split-of` with `--parent` or `--top` places and owns the session as those options do today.
- The split itself (numbered splits, marks, widths, unsplit, the window's Split Session) is
  unchanged from the splits branch.
- The agent skill: a split helper sits beside the session it splits, is not the agent's and is
  not closed with it; the agent closes it by ID when done; the level rule (by `parent`) is
  unchanged.
- README and ARCHITECTURE.md follow; unit, integration and E2E tests cover placement and owner.

### Out of scope
Splits as part of the session tree (the splits-tree variant); closing an agent's sessions with
the agent; ownership of sessions made with `--parent`/`--top`.

### Acceptance criteria
- From inside top-level `lead`, `session new --split-of lead` gives `parent` null, `owner`
  "user", input unlocked, right after `lead`'s block in `session list`, in a split [lead, new].
- From inside `w`, a child of `lead`, `session new --split-of w` gives `parent` = lead,
  `owner` = lead, input locked, right after `w`'s block.
- `--split-of lead --parent lead` gives a child of `lead` owned by the caller; `--split-of lead
  --top` a top-level session at the end owned by the caller, as before.
- `session.create {splitOf}` over the API gives the same placement and owner as the CLI.
- In the window (E2E) an agent's split pane shows at the same sidebar place, with the same lock,
  as the user's Cmd+\ on the same session.
- `mindal skill show` describes the placement, the owner and closing split helpers by ID;
  typecheck, unit, integration and E2E pass.

## Architecture

### Overview
One rule in the Model decides the placement and the owner of a split helper; the CLI stops
sending a default parent when `--split-of` is given; the window's Split Session is untouched.

### Components

**Model (`src/core/model.ts`, `createSession`)**
- When `splitOf` is given and none of `parent`, `top`, `after` is, the call is treated as
  `after = splitOf` for the placement: the new session takes X's parent (null for a top-level X)
  and goes right after X's block (`blockEnd`), keeping the pre-order.
- The rule never fires when `after` is given, so the window's Split Session (`after` + `splitOf`,
  no owner: owner `user`, unlocked) stays as it is; on a child session the user's Cmd+\ is owned
  by the user while an agent's `--split-of` is owned by the child's parent.
- In that case the owner is not the `owner` param: it is X's parent when X has one, else `user`.
  `userInput` follows the existing rule (locked iff owner ≠ `user`).
- The rule does not depend on the caller: with or without `MINDAL_SESSION_ID` (or an `owner`
  param over the API) the placement and the owner are the same.
- Every other combination is unchanged: `splitOf` + `parent`/`top` places as those say and owns
  by the `owner` param; `after` (+ `splitOf`, the window's Split Session, which sends no owner)
  is unchanged; `after` with `parent`/`top` stays `invalid_params`.
- The doc comment of `createSession` states the rule. Events are unchanged
  (`session.created`, `session.updated` for split members, `workspace.updated`).

**CLI (`src/cli/main.ts`, `session new`)**
- With `--split-of` and neither `--parent` nor `--top`, it sends no `parent` (the calling
  session is no longer the default parent); it still sends `owner = MINDAL_SESSION_ID` (the
  Model ignores it in this case, so the API and the CLI agree).
- `--split-of` with `--parent`/`--top` sends them as today.
- The help text (details and the `--parent` option's default) says where a `--split-of` session
  goes and who owns it.
- The error mapping of a foreign `splitOf` stays as it is (the Model checks `splitOf`; no `after`
  is sent by the CLI).

**Skill (`src/cli/skill.md`)**
- The opening rule "Sessions you create belong to your session … locked" and the tree paragraph
  name the exception: a session opened with `--split-of` (without `--parent`/`--top`).
- `## Splits: helpers side by side`: a split helper is placed as when the user splits `<s>` in
  the window (`<s>`'s parent, right after `<s>`'s block); it is owned by the session it lands
  under (the user's, input unlocked, when it is top-level), not by the agent, and is not closed
  with the agent: close it by ID yourself when done, nothing else closes it. The level rule
  (by `parent`) is unchanged, and the skill says what it gives: a split helper is at the level of
  the session it splits. One line says that the owner only decides the input lock: `write`,
  `press`, `read`, `wait`, `close` and `unsplit` work on a split helper as on any session.
- Its bullet "It works with … `--parent` and `--top` as usual" says these bring back the old
  placement and the caller as owner.
- `tests/unit/skill-split.test.ts` pins the new statements (placement, owner, close by ID).

**Docs**
- README (the splits paragraph, the `session new` row, the tree paragraph's "a session an agent
  creates … is shown under that session", and the window paragraph's "A session an agent created
  is locked", each with the `--split-of` exception), ARCHITECTURE.md (Model splits note,
  `createSession` rules, CLI table row of `session new`, the skill line, the tests table if a row
  changes).

**Tests**
- Unit `tests/unit/split-model.test.ts`: `splitOf` alone with a top-level X and with a child X
  (placement, parent, owner, lock, even with an `owner` param); `splitOf` + `parent`/`top` keep
  the `owner` param; `after` + `splitOf` unchanged.
- Integration `tests/integration/cli.test.ts`: the split test follows (from inside top-level `a`:
  parent null, owner user, unlocked, right after `a`'s block; from inside a child `w` of `lead`:
  parent lead, owner lead, locked, right after `w`'s block; `--parent`/`--top` with `--split-of`
  owned by the caller). `tests/integration/api-server.test.ts`: `session.create {splitOf, owner}`
  over the socket gives the same placement and owner.
- Existing tests that encode the old placement of `splitOf` alone (e.g. the unit test "splitOf
  alone puts the session at the end of the top level", `cli.test.ts`'s split test, E2E split
  orders) are updated to the new rule, not deleted.
- E2E `tests/e2e/split.spec.ts`: an agent's `--split-of` on a top-level session (the CLI run
  with `MINDAL_SESSION_ID` of a session) lands in the sidebar at the same place, unlocked (no
  lock line), as Cmd+\ on the same session; one with a child session lands under its parent,
  locked. Screenshot.

### Data flow
CLI `session new --split-of X` → `session.create {workspace, splitOf, owner, …}` → Model:
placement as `after = X`, owner = X.parent ?? user → events → window and CLI output.

### Files
`src/core/model.ts`, `src/cli/main.ts`, `src/cli/skill.md`, `README.md`, `ARCHITECTURE.md`,
`tests/unit/split-model.test.ts`, `tests/unit/skill-split.test.ts`,
`tests/integration/cli.test.ts`, `tests/integration/api-server.test.ts`,
`tests/e2e/split.spec.ts`.

### Project's user
- PROJECT_USER: the agent (Claude Code) driving Mindal with the `mindal` CLI and skill from inside a session, and the person at the Mindal window who watches its sidebar and splits.
- USER_FACING: yes

## Tasks

### Task 1: The Model and the CLI place and own a split helper as the window does (user-facing)
- [x] `createSession`: `splitOf` alone (no `parent`/`top`/`after`) places the session as `after = splitOf` and makes its owner X's parent, or `user` for a top-level X, ignoring the `owner` param; the doc comment states it
- [x] `session new`: with `--split-of` and neither `--parent` nor `--top` no default `parent` is sent; help text (details, `--parent` default) says where the session goes and who owns it
- [x] Existing unit, integration and E2E tests that encode the old placement or owner of `splitOf` alone are updated to the new rule, not deleted (the E2E file runs green)
- [x] Unit tests in `tests/unit/split-model.test.ts`: top-level X, child X, with an `owner` param, `splitOf` + `parent`/`top`, `after` + `splitOf` unchanged
- [x] Integration: `tests/integration/cli.test.ts` split test (top-level and child cases, `--parent`/`--top` with `--split-of`), `tests/integration/api-server.test.ts` `session.create {splitOf, owner}` over the socket
- [x] ARCHITECTURE.md: the Model's splits note and `createSession` rules, the CLI table row of `session new`; README's `session new` row, splits paragraph, tree paragraph (where an agent's session is shown) and window paragraph (an agent's session is locked), each with the `--split-of` exception

### Task 2: The skill and the window check (user-facing)
- [x] `src/cli/skill.md`: the exception in the opening ownership rule and the tree paragraph; the Splits section on placement, owner, not closed with the agent, close by ID yourself; the level rule unchanged, a split helper at the level of the session it splits; the owner only decides the input lock (write/press/read/wait/close/unsplit work as on any session)
- [x] `tests/unit/skill-split.test.ts` pins the placement, owner and close-by-ID statements
- [x] E2E in `tests/e2e/split.spec.ts`: an agent's `--split-of` (CLI run with `MINDAL_SESSION_ID` of a session) on a top-level session lands where Cmd+\ on it lands, unlocked like it; on a child session at the same sidebar place as Cmd+\ on it, but owned by the child's parent and locked; screenshot
- [x] ARCHITECTURE.md's skill line and tests table follow

## Decisions

- Cmd+\ (the window's Split Session) stays as it is: owner `user`, unlocked, also on a child session; the new owner rule fires only for `splitOf` without `parent`/`top`/`after`, so on a child an agent's split is owned by the child's parent and locked while the user's is the user's. The E2E criterion compares place and lock on a top-level session and the place only on a child. Proposed by: architect. Why: the specification keeps the window's Split Session unchanged; the two agree on a top-level session.
- The CLI sends no default `parent` with `--split-of` (without `--parent`/`--top`) but still sends `owner`; the Model ignores that owner in this case. Proposed by: architect. Why: the Model can only decide when it can tell the caller's default from an explicit `--parent`, and an API caller sending its own owner gets the same result.
- The CLI's `session new` help and the skill's general ownership line state the `--split-of` exception, and the skill says `--parent`/`--top` with `--split-of` bring back the old placement and owner. Proposed by: architect. Why: they would otherwise describe the old behaviour.
- The skill says a split helper is at the level of the session it splits (what the unchanged `parent` rule gives), that the owner only decides the input lock, and that the agent closes its split helpers by ID itself. Proposed by: user agent. Why: an agent following the level rule or reading "not the agent's" would otherwise misjudge its level or think it may not drive the helper.
- The placement and owner of `splitOf` alone do not depend on the caller (from inside a session, outside one, or over the API). Proposed by: user agent. Why: the specification says the Model decides for any API call.
- README's tree paragraph and its lock paragraph also name the `--split-of` exception. Proposed by: user agent. Why: they would otherwise describe the old placement and lock.
- Not done: `tests/e2e/sidebar-resize.spec.ts` (mouse drags of the sidebar width) failed intermittently in full E2E runs on the development machine, on the base branch `splits` (60b590d) too, and passes when run alone; this branch changes no sidebar code. Proposed by: main session. Why: beyond the task.
