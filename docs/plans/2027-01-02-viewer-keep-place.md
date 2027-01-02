# Keep the reader's place over a session switch

## Specification

### Goal
A page open in the viewer is where the reader left it after they looked at another session, on every OS.

### Requirements
- A markdown page, an HTML file (with and without `--js`) and a URL page stay at the reader's scroll position when another session is selected and the page's session is selected again, on macOS, Linux and Windows.
- The same after a quick switch there and back, at the very end of a page, and in a pane of a split.
- When a file page's file changes while its session is hidden, the page shows the new content at the reader's position once its session is selected again.
- The page is never moved after the reader has started to scroll it again, also while a reloaded page still loads something slow (a picture from the web).
- The viewer's isolation stays as it is: the same sandbox, nothing new that the page can see or change; a hidden page draws no frames, as before, and does not take the keyboard from the selected session.

### Out of scope
- Text and diff pages: they keep their place themselves and are hidden as before.
- A place kept over a window reload, a closed viewer or a restart; new settings, commands or UI.

### Acceptance criteria
- An E2E test scrolls a markdown page, an HTML file without and with `--js` and a URL page, switches to another session and back, and finds each where it was; it fails without the fix on macOS, Linux and Windows CI.
- E2E tests cover the quick switch there and back, the page's end in a split, the file rewritten while its session is hidden, a reader who scrolls on while the reloaded page still loads a picture, a late picture above the place of a reader who does nothing, and a hidden `--js` page that asks for the focus while the user types in another session.
- The existing viewer, text page, diff page and split E2E tests pass.
- `npm run typecheck`, `npm test` and `npm run test:e2e` pass; `ARCHITECTURE.md` and `AGENTS.md` describe the change.

## Architecture

### Project's user
A person working with agents in the Mindal desktop app, who reads the pages that agents open over sessions. User-facing: yes.

### What happens without the fix
The window hides a pane with `display: none`. Chromium then takes the frame's page out of layout: its scroll position reads 0 while hidden, for every kind of page on every OS. When the pane is shown again Chromium brings the position back only where scrollbars take no room. Measured in Electron on macOS with both scrollbar settings (`-AppleShowScrollBars Always` / `WhenScrolling` as the app's arguments); on Linux and Windows scrollbars always take room.

| Page | macOS, overlay scrollbars | macOS, scrollbars always shown (also the default with a mouse) | Linux, Windows |
| --- | --- | --- | --- |
| markdown | keeps its place | back at its top | back at its top |
| HTML file, with or without `--js` | keeps its place | back at its top | back at its top (same mechanism; shown by the E2E test on CI) |
| URL page | keeps its place | back at its top | back at its top (same mechanism; shown by the E2E test on CI) |
| text, diff | keep their place themselves | same | same |

### The fix: a hidden page stays laid out
- While its pane is hidden, a viewer that shows a page not of Mindal's own (`!isOwnPage`: markdown, HTML, URL, `file`) stays laid out at the size it had, and is only invisible. Chromium never drops its position, so nothing is read, set or raced. Measured: with `visibility: hidden` the position stays (also read while hidden) and the page's `requestAnimationFrame` stops, as with `display: none`.
- `src/renderer/viewer-view.ts`: `paneShown(shown)` does this for those kinds next to the `hidden` / `shown` messages of text pages. Hiding: the element's current width and height set as inline styles and a class (`kept`) added; showing: both removed. A viewer replaced by a text or diff page while hidden loses the class and the size (`update`), so that page is hidden as before. A viewer that has never been laid out (opened over a hidden session) gets no class and is not laid out until it is shown, as before; its page is at its top anyway.
- `src/renderer/terminal-view.ts`, `TerminalArea.show()`: all leaving panes' viewers are told (and measured) before the first pane is hidden or its bar emptied: hiding one pane of a split widens the other. The pane's `hidden` attribute stays what it is (`Pane.shown`); the terminal view and the bar hide themselves already.
- `src/renderer/styles.css`: `.pane[hidden]:has(> .viewer.kept)` is laid out out of the flow (`position: absolute` in `#terminal-area`, no place in the flex row) and `visibility: hidden`: it takes no clicks and no Tab, and its frame loses the focus it had. `#terminal-area` has `overflow: clip`: a window made smaller (or a sidebar made wider) meanwhile leaves the hidden page sticking out, and its own `scrollIntoView()` would scroll the app's `body`, the whole window with it, for good. Not `overflow: hidden`, which a script can scroll.
- A page's own script can still ask for the focus from there. `window.focus()` already took the keyboard from under `display: none`; `input.focus()` did not, and does in a page that stays laid out (measured; `inert` and `content-visibility: hidden` do not stop it). So the window gives the keyboard back: on the app page's `blur`, in a task of its own, when `document.activeElement` is in a hidden pane, `window.focus()` and then the focus to the shown pane (`src/renderer/terminal-view.ts`, next to `watchFrameFocus`, which must not select the hidden pane's session). Directly in the `blur` handler it is too early: the keys still go to the page. Before that the page is taken out of layout (`ViewerView.stopKeeping`), where `input.focus()` does nothing: a page that asks again whenever it loses the focus, or on a timer, would fight the window for the keyboard (measured: 16 of 41 typed keys lost, the processes busy). The focus goes to the element that had it (the last `focusout`: a terminal, a text field), else to what is left around it, else to the focused pane.
- From a shown viewer's page the focus goes to a hidden one's without any event in the app's page, whose `document.activeElement` stays the shown frame (measured); only main sees it (`webContents.focusedFrame`). Main sends `{session, focused: true}` (`VIEWER_CHANNEL`) when a key comes to a viewer frame that is not the selected session's (`before-input-event`); the window then takes the keyboard back from a hidden pane, and selects a shown one. The keys go to the shown page again; the caret in a field of that page is gone, as Chromium takes it away when another frame's element gets the focus.
- The size is the one at hiding: the session bar's row is empty while hidden, and a taller page would clamp a position near its end. A window resized meanwhile changes the page's size when it is shown, as a shown page's.

### The reload
- `src/main/viewer-scroll.ts` `reloadKeepingScroll` reads the position before a reload: with the fix it reads the reader's position in a hidden page too.
- It sets the position after the page's whole load, up to 10 s later with a slow picture, and would move a reader who has scrolled by then. It now has one step, at `dom-ready` of the frame: the position is set at once, and set again at the page's own `load` event unless the reader has given the page input in between. The second time is needed: pictures above the place have no height before they come, and Chromium then keeps the wrong paragraph in view by moving the position itself (measured: 1500 became 1782), so a changed position is no sign of the reader.
- Both are done by one expression evaluated in the isolated world the steps run in already: it scrolls, and unless the document is already complete it adds passive capture listeners on the window for `wheel`, `touchstart`, `pointerdown` and `keydown`, each of which ends the restore (a modifier key alone does not: it may begin Next Session), and one for `load`, which ends it and scrolls again. Measured in Mindal: these listeners go on working after the debugger is detached, also in a page whose own scripts are off, and a press on the scrollbar ends the restore too. The page sees none of it. While the restore waits, its place stands in a variable of that world, and the next reload reads it there: a file written several times in a row finds the page moved by the pictures that have come, or still too short for the place.
- The scroll uses `behavior: 'instant'`, or a page with `scroll-behavior: smooth` would glide there.
- `src/main/ipc.ts`: the wait for the frame's load becomes a wait for its `dom-ready` (still ended by a failed load, a timeout and `cancel`, which remove the listeners). A reload may bring a new frame object, so the one to listen on is taken when the new document is committed (`did-frame-navigate`), which its `dom-ready` follows. An aborted load (-3) ends nothing: it is the old page's, when its file changes again while a picture is still on its way (measured).

### Tests
- `tests/e2e/helpers.ts`: `launchApp({ args })`, extra arguments of the app. The new tests pass `-AppleShowScrollBars Always` on macOS, so they fail without the fix there too.
- `tests/e2e/viewer.spec.ts`: the tests of the acceptance criteria. `tests/unit/viewer-scroll.test.ts`: the reload's rules over the fake debugger.

## Tasks

### Task 1: E2E tests of the lost place
- [x] `launchApp({ args })` in `tests/e2e/helpers.ts`
- [x] E2E in `viewer.spec.ts`, launched with `-AppleShowScrollBars Always` on macOS: a markdown page, an HTML file without and with `--js`, and a URL page, each scrolled with the wheel, are where they were after another session was selected and the first one again, also after a quick switch there and back (the position is read after the page has drawn frames again, so a page that jumps late fails)
- [x] E2E: a markdown page scrolled to its very end in one pane of a split is at its end after a third session was selected and the split again
- [x] E2E: a markdown file rewritten while its session is hidden shows the new text at the reader's position once its session is selected again
- [x] Build, run the new tests: they fail on the lost position and on nothing else (the fix is Task 2; commit them failing)

### Task 2: Keep a hidden page laid out (user-facing)
- [x] `ViewerView.paneShown` / `update`, `TerminalArea.show()`, `styles.css` and the keyboard given back from a hidden page as in the architecture; the code comments that say a hidden pane is not laid out brought up to date
- [x] E2E: a hidden `--js` page focuses its field on a timer, and at its load after its file was rewritten: text typed meanwhile arrives in the selected session's terminal, which stays selected; after a click into a page and a switch to another session, typed text arrives there
- [x] The tests of Task 1 pass; all of `viewer.spec.ts`, `viewer-text.spec.ts`, `view-diff.spec.ts` and `split.spec.ts` pass
- [x] `ARCHITECTURE.md` (the viewer in the renderer) and `AGENTS.md` (this plan in the list, the viewer E2E notes: `launchApp({ args })`, the scrollbar setting) in the same commit

### Task 3: A reload never moves a reader who scrolls (user-facing)
- [x] `FrameScroll.write`, `reloadKeepingScroll` and the wait in `ipc.ts` as in the architecture; unit tests in `viewer-scroll.test.ts` (the order of the steps, a page at its top, a failed load, a reload that did not start; what the expression does in the page is the E2E tests')
- [x] E2E: a markdown file with a picture that a local server holds back is rewritten while its session is hidden; the page is at the reader's position when its session is selected, the reader scrolls on, and the same paragraph is at the top of the view when the picture has come and the page has loaded
- [x] E2E: the same with the held-back picture above the reader's place and a reader who does nothing: once the page has loaded, the position and the paragraph at the top of the view are those from before the rewrite
- [x] `ARCHITECTURE.md` (`app.reloadViewer`) in the same commit

## Decisions
- The hidden page stays laid out and invisible, instead of its position being read before the switch and set after it. Why: nothing can race with the reader or with a quick switch, no script or debugger is involved, and every kind of page is covered by one rule.
- URL pages are kept too. Why: they lose their place by the same mechanism, and leaving them out would take an extra condition.
- Text and diff pages are still hidden with `display: none`. Why: they keep their place themselves, and the text page's following of a log is built on being told that it is not laid out.
- The page keeps the size it had when it was hidden. Why: the session bar's row is empty and a split's other panes are gone while it is hidden; a taller or wider page would move a position near its end.
- A reader who scrolls a reloaded page before its document is ready may still be moved once. Why: that time is a few milliseconds for a local file, and there is no document yet whose input could be watched.
- The place is not set after the load when the step at `dom-ready` fails. Why: a later step would fail for the same reasons (no such frame, the debugger taken), and could move a reader who has scrolled meanwhile.
- The keyboard is given back when a hidden page takes it, rather than kept from it. Why: Chromium has no way to refuse it. A key pressed in the few milliseconds between may still reach the page; before, `window.focus()` in a hidden page kept the keyboard for good.
- A hidden page that takes the keyboard is hidden with `display: none` from then on, and may lose its place. Why: the user's keys matter more than that page's place, and out of layout its fields cannot ask again. `window.focus()` still can (measured): a page that calls it again and again while hidden goes on taking keys, as it did before the page was kept laid out.
- The focus gone from a shown viewer's page to a hidden one is noticed at the next key, which the hidden page still gets. Why: neither Electron nor the page has an event for it, and looking for it by a timer would cost more than this rare case is worth.
- After a reload the reader's input decides whether the position is set again, not a changed position. Why: pictures that come late, an `#anchor` in the URL and a page's own scripts move the position too.
- Any key but a modifier alone, and any press, counts as the reader's input after a reload. Why: telling the ones that scroll from the others would take a list of keys per OS; a click while pictures are still on their way costs at most their height.
- Not done: the caret put back in a page's own text field after a switch to another session and back. Why: beyond the task; it was lost before too.
- Not done: the place kept when a file is deleted and written again while its session is hidden. Why: beyond the task; the page between shows "file not found" and has no place.
- The tests ask macOS for scrollbars that take room. Why: with overlay scrollbars Chromium brings the position back itself and the tests would pass without the fix.
