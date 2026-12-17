// One xterm.js per opened session (created when the session is first selected, hidden while
// another one is shown). A view attaches with a snapshot of the session's headless terminal and
// then applies the live output in order (`OutputGate`); `resync` fetches a new snapshot. A session
// an agent locked shows the lock line below the terminal, which gives up that height (fewer rows)
// while it is shown; the app's shortcuts pass through to the menu, and Shift+Enter sends ESC CR
// (a new line in Claude Code's prompt). Files dropped on the terminal area type their quoted
// paths into the shown session, like typed input; a file dropped elsewhere in the window does
// nothing (the window never opens it). Cmd+click (Ctrl+click elsewhere) on a terminal hyperlink
// (OSC 8) opens it through main. The wheel over a program that tracks the mouse sends one wheel
// report per two rows scrolled (`WheelRows`). While the sidebar is dragged, column changes are
// paced (`ColumnPacer`): at most one per 100 ms, the final size at once when the drag ends.
// Every view takes the terminal's look (font, size, theme) from the settings at once
// (`TerminalArea.setLook`): the shown one refits then, a hidden one when it is shown; a new theme
// brings a new snapshot, so the colours the program set stay on top of it.
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import { DEFAULT_TERMINAL_FONT_FAMILY, TERMINAL_FONT_SIZE } from '../core/settings-table';
import { swallowQueries } from '../core/terminal-queries';
import { DARK_THEME } from '../core/terminal-theme';
import type { SessionId } from '../core/types';
import type { OutputMessage, SnapshotResult } from '../preload/messages';
import type { TerminalLook } from './app-settings';
import { ColumnPacer } from './column-pacer';
import { droppedPathsText } from './drop';
import { LockLine } from './lock-line';
import { OutputGate, type OutputBatch } from './output-gate';
import { flashesLockLine, isAppShortcut, keyInput } from './shortcuts';
import { WHEEL_SCALE, WheelRows } from './wheel';

/** The look before the settings are known: their defaults. */
export const DEFAULT_LOOK: TerminalLook = { fontFamily: DEFAULT_TERMINAL_FONT_FAMILY, fontSize: TERMINAL_FONT_SIZE.default, theme: DARK_THEME };

export interface TerminalOptions {
  /** Whether an agent has locked the session (main drops the user's input then). */
  isLocked(session: SessionId): boolean;
}

/**
 * The parts of xterm.js's internals that send a mouse report the way it sends its own (the
 * program's protocol and encoding, the pointer's cell). xterm.js is pinned to an exact version;
 * without them the wheel stays xterm.js's.
 */
interface MouseInternals {
  coreMouseService: {
    triggerMouseEvent(event: {
      col: number;
      row: number;
      x: number;
      y: number;
      button: number;
      action: number;
      ctrl: boolean;
      alt: boolean;
      shift: boolean;
    }): boolean;
  };
  _mouseService: { getMouseReportCoords(event: MouseEvent, element: HTMLElement): { col: number; row: number; x: number; y: number } | undefined };
  _renderService: { dimensions: { css: { cell: { height: number } } } };
  screenElement: HTMLElement | undefined;
}

/** xterm.js's `CoreMouseButton.WHEEL` and `CoreMouseAction.UP` / `DOWN`. */
const WHEEL_BUTTON = 4;
const WHEEL_UP = 0;
const WHEEL_DOWN = 1;

function mouseInternals(terminal: Terminal): MouseInternals | null {
  const core = (terminal as unknown as { _core?: Partial<MouseInternals> })._core;
  if (
    typeof core?.coreMouseService?.triggerMouseEvent !== 'function' ||
    typeof core._mouseService?.getMouseReportCoords !== 'function' ||
    !core._renderService ||
    !core.screenElement
  ) {
    return null;
  }
  return core as MouseInternals;
}

export class TerminalView {
  readonly element: HTMLDivElement;
  readonly terminal: Terminal;
  private readonly fitAddon = new FitAddon();
  private readonly gate = new OutputGate();
  private readonly wheelRows = new WheelRows(WHEEL_SCALE);
  private readonly lockLine: LockLine;
  private disposed = false;
  /** Bumped by every attach: a late snapshot of an earlier attach is ignored. */
  private attachRun = 0;
  /** Attaches so far: the first one and one per `resync` (diagnostics and E2E tests). */
  get attaches(): number {
    return this.attachRun;
  }
  /** Set while the terminal takes a snapshot's size, which main's terminal already has. */
  private takingSnapshotSize = false;
  /** A theme change dropped the colours the program set while hidden: a new snapshot brings them back when shown. */
  private colorsDropped = false;

  constructor(
    readonly session: SessionId,
    container: HTMLElement,
    private readonly options: TerminalOptions,
    /** Whether the columns may change now (false while a sidebar drag holds them back). */
    private readonly mayChangeColumns: () => boolean = () => true,
    look: TerminalLook = DEFAULT_LOOK,
  ) {
    this.element = document.createElement('div');
    this.element.className = 'terminal-view';
    this.element.dataset.session = session;
    container.appendChild(this.element);
    // xterm.js fits to this element; the lock line below it takes its height when shown.
    const host = document.createElement('div');
    host.className = 'terminal-host';
    this.element.appendChild(host);

    this.terminal = new Terminal({
      fontFamily: look.fontFamily,
      fontSize: look.fontSize,
      scrollback: 10_000,
      allowProposedApi: true,
      theme: { ...look.theme },
      // OSC 8 hyperlinks open with Cmd+click (Ctrl+click elsewhere), as in VS Code; main opens
      // http(s) and mailto links only. Without a handler xterm.js asks with `confirm()` and the
      // window denies the new window anyway.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, url) => {
          if (!(window.mindal.platform === 'darwin' ? event.metaKey : event.ctrlKey)) return;
          void window.mindal.invoke('app.openLink', { url }).catch(() => {});
        },
      },
    });
    // Main's terminal answers the program's queries, shown or not, locked or not: this one answers none.
    swallowQueries(this.terminal.parser);
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.open(host);
    this.loadWebgl();
    this.lockLine = new LockLine(this.element);
    this.setLocked(options.isLocked(session));

    // One handler (a second call would replace it). The app's shortcuts are not the program's
    // keys: xterm.js neither sends nor cancels them, so the app menu's accelerators see them.
    // Keys with bytes of our own (Shift+Enter) are sent here, on keydown, as typed input (it
    // scrolls to the bottom and flashes the lock line like any key); xterm.js gets neither the
    // keydown nor the keypress, so it sends no `\r`.
    this.terminal.attachCustomKeyEventHandler((event) => {
      if (isAppShortcut(event, window.mindal.platform)) return false;
      const data = keyInput(event);
      if (data === null) return true;
      if (event.type === 'keydown') {
        event.preventDefault();
        this.terminal.input(data, true);
      }
      return false;
    });
    this.terminal.attachCustomWheelEventHandler((event) => this.wheel(event));
    this.terminal.onData((data) => this.input(data));
    // X10 mouse reports (bytes over 127 that are not UTF-8): main writes them byte for byte.
    this.terminal.onBinary((data) => this.input(data, true));
    this.terminal.onResize(({ cols, rows }) => {
      if (this.takingSnapshotSize) return;
      void window.mindal.invoke('session.resize', { session, cols, rows }).catch(() => {});
    });
  }

  /** User input for the session (typed, pasted or a dropped file's path); `binary`: one byte per character. */
  input(data: string, binary = false): void {
    // Main decides (it drops input to a locked session, and Enter unlocks it); the line shows it.
    // Binary input is only ever X10 mouse reports, which do not flash it.
    if (this.options.isLocked(this.session) && !binary && flashesLockLine(data)) this.lockLine.flash();
    const params = binary ? { session: this.session, data, binary } : { session: this.session, data };
    void window.mindal.invoke('session.input', params).catch(() => {});
  }

  /**
   * The wheel over a program that tracks the mouse: one wheel report per two rows the movement
   * adds up to (`WHEEL_SCALE`; xterm.js sends at most one per event, and a trackpad's at 30%).
   * Returns whether xterm.js handles the event itself: always when the program does not track the
   * mouse (it scrolls the scrollback, or sends arrow keys in the alternate screen).
   */
  private wheel(event: WheelEvent): boolean {
    // X10 mode (`CSI ? 9 h`) reports no wheel. Shift+wheel is horizontal scrolling on some
    // systems: xterm.js ignores it, so do we.
    const mode = this.terminal.modes.mouseTrackingMode;
    if (mode === 'none' || mode === 'x10' || event.shiftKey) {
      this.wheelRows.reset();
      return true;
    }
    const core = mouseInternals(this.terminal);
    if (!core) return true;
    const rows = this.wheelRows.add(event.deltaY, event.deltaMode, core._renderService.dimensions.css.cell.height, this.terminal.rows);
    if (rows === 0) return false;
    const position = core._mouseService.getMouseReportCoords(event, core.screenElement!);
    if (!position) return false;
    const action = rows < 0 ? WHEEL_UP : WHEEL_DOWN;
    for (let i = 0; i < Math.abs(rows); i++) {
      // A fresh object each time: xterm.js turns the cell 1-based in place.
      core.coreMouseService.triggerMouseEvent({
        ...position,
        button: WHEEL_BUTTON,
        action,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
      });
    }
    return false;
  }

  /** The WebGL renderer, or xterm's DOM renderer when WebGL is not available (or its context is lost). */
  private loadWebgl(): void {
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      this.terminal.loadAddon(webgl);
      this.element.dataset.renderer = 'webgl';
    } catch {
      this.element.dataset.renderer = 'dom';
    }
  }

  /** Fetches a snapshot of the session and writes it into a clean terminal, then the output after it. */
  async attach(): Promise<void> {
    const run = ++this.attachRun;
    this.colorsDropped = false;
    this.gate.begin();
    let snapshot: SnapshotResult;
    try {
      snapshot = await window.mindal.invoke<SnapshotResult>('session.snapshot', { session: this.session });
    } catch {
      return; // closed meanwhile: the view goes away with its session
    }
    if (this.disposed || run !== this.attachRun) return;
    // Batches of an earlier attach may still wait in xterm's write queue, and `reset()` and
    // `resize()` act at once without emptying it: do both in order with the queue, once it has
    // parsed everything written before (an empty write's callback runs then).
    this.terminal.write('', () => {
      if (this.disposed || run !== this.attachRun) return;
      this.terminal.reset();
      // The snapshot is parsed at its own size; the window's size wins once it is parsed.
      if (snapshot.cols !== this.terminal.cols || snapshot.rows !== this.terminal.rows) {
        this.takingSnapshotSize = true;
        try {
          this.terminal.resize(snapshot.cols, snapshot.rows);
        } finally {
          this.takingSnapshotSize = false;
        }
      }
      this.terminal.write(snapshot.data, () => this.fit());
      for (const batch of this.gate.ready(snapshot.seq)) this.writeBatch(batch);
    });
  }

  /** Output for this session from main. */
  receive(message: OutputMessage): void {
    if (this.disposed) return;
    if (message.kind === 'resync') {
      void this.attach();
      return;
    }
    for (const batch of this.gate.push(message)) this.writeBatch(batch);
  }

  private writeBatch(batch: OutputBatch): void {
    const chars = batch.data.length;
    const run = this.attachRun;
    // Acknowledged once parsed, so main never sends far ahead of what the terminal keeps up with.
    // Not after a new attach began: main restarted its count with that snapshot request.
    this.terminal.write(batch.data, () => {
      if (run === this.attachRun) window.mindal.ack(this.session, chars);
    });
  }

  get visible(): boolean {
    return !this.element.hidden;
  }

  /** Shows or removes the lock line; the terminal gives up its height or takes it back. */
  setLocked(locked: boolean): void {
    if (this.lockLine.shown === locked) return;
    this.lockLine.set(locked);
    this.fit();
  }

  /**
   * Takes a new font, text size or theme; the cell size changes with the font, so a shown terminal
   * refits at once (and again after the next frame, once the renderer has measured the new
   * cells); a hidden one refits when it is shown. A new theme drops the colours the program set
   * (OSC 4/10/11/12): a new snapshot, whose sequences set them again on top of the theme, comes at
   * once for a shown terminal and when it is shown for a hidden one.
   */
  setLook(look: TerminalLook): void {
    if (this.disposed) return;
    const options = this.terminal.options;
    if (options.fontFamily !== look.fontFamily) options.fontFamily = look.fontFamily;
    if (options.fontSize !== look.fontSize) options.fontSize = look.fontSize;
    // Only a new theme: xterm.js's colours the program set (OSC 4/10/11/12) go with a theme change.
    const newTheme = JSON.stringify(options.theme) !== JSON.stringify(look.theme);
    if (newTheme) options.theme = { ...look.theme };
    this.fit(false);
    requestAnimationFrame(() => this.fit(false));
    if (newTheme && this.visible) void this.attach();
    else if (newTheme) this.colorsDropped = true;
  }

  /** The look in use (diagnostics and E2E tests). */
  get look(): { fontFamily: string; fontSize: number; background: string } {
    const options = this.terminal.options;
    return { fontFamily: options.fontFamily ?? '', fontSize: options.fontSize ?? 0, background: options.theme?.background ?? '' };
  }

  /** Shows the terminal and fits it to the window's size at once, even during a sidebar drag. */
  show(): void {
    this.element.hidden = false;
    this.fit(false);
    if (this.colorsDropped) void this.attach();
  }

  focus(): void {
    this.terminal.focus();
  }

  hide(): void {
    this.element.hidden = true;
  }

  /**
   * Fits the terminal to its element (only while shown); a new size goes to main through
   * `onResize`. A column change that `mayChangeColumns` holds back keeps the columns (their refit
   * comes later); the rows still change at once. `paced` false skips that check: a terminal just
   * shown takes the window's columns at once, so main never gets a stale width for it.
   */
  fit(paced = true): void {
    if (this.disposed || this.element.hidden) return;
    const size = this.fitAddon.proposeDimensions();
    if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;
    let cols = Math.max(2, size.cols);
    const rows = Math.max(1, size.rows);
    if (paced && cols !== this.terminal.cols && !this.mayChangeColumns()) cols = this.terminal.cols;
    if (cols !== this.terminal.cols || rows !== this.terminal.rows) this.terminal.resize(cols, rows);
  }

  /** The terminal's size in cells (diagnostics and E2E tests). */
  get size(): { cols: number; rows: number } {
    return { cols: this.terminal.cols, rows: this.terminal.rows };
  }

  /** The terminal's text, one string per buffer line (diagnostics and E2E tests). */
  text(): string[] {
    const buffer = this.terminal.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buffer.length; y++) lines.push(buffer.getLine(y)?.translateToString(true) ?? '');
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.terminal.dispose();
    this.element.remove();
  }
}

/** The terminal area: one view per opened session, the selected one shown. */
export class TerminalArea {
  private readonly views = new Map<SessionId, TerminalView>();
  private current: SessionId | null = null;
  /** The font, size and theme every view takes (new views too). */
  private look: TerminalLook = DEFAULT_LOOK;
  private readonly empty: HTMLDivElement;
  /** Paces the shown terminal's column changes while the sidebar is dragged. */
  private readonly columns = new ColumnPacer(
    {
      now: () => performance.now(),
      setTimer: (callback, ms) => window.setTimeout(callback, ms),
      clearTimer: (timer) => window.clearTimeout(timer as number),
    },
    () => this.currentView()?.fit(),
  );

  constructor(
    private readonly container: HTMLElement,
    private readonly options: TerminalOptions,
  ) {
    this.empty = document.createElement('div');
    this.empty.className = 'terminal-empty';
    this.empty.textContent = 'No session. Create one with + in the sidebar.';
    container.appendChild(this.empty);
    // The window, the sidebar's width and the session bar under the area (shown or hidden) change
    // its size: the shown terminal refits.
    let frame = 0;
    new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => this.currentView()?.fit());
    }).observe(container);
    this.handleFileDrops();
  }

  /**
   * Files dragged over the window: dropped on the terminal area, their paths are typed into the
   * shown session; elsewhere nothing happens. Without this Electron would open the file in the
   * window in place of the app.
   */
  private handleFileDrops(): void {
    const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') ?? false;
    const onTerminal = (event: DragEvent): boolean =>
      event.target instanceof Node && this.container.contains(event.target) && this.currentView() !== undefined;
    // Capture phase: before xterm.js's own elements see the events.
    const capture = { capture: true };
    document.addEventListener(
      'dragover',
      (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        event.dataTransfer!.dropEffect = onTerminal(event) ? 'copy' : 'none';
      },
      capture,
    );
    document.addEventListener(
      'drop',
      (event) => {
        if (!hasFiles(event)) return;
        event.preventDefault();
        const view = this.currentView();
        if (!view || !onTerminal(event)) return;
        const paths = [...(event.dataTransfer?.files ?? [])].map((file) => window.mindal.pathForFile(file));
        const text = droppedPathsText(paths, window.mindal.platform);
        if (text === '') return;
        view.input(text);
        view.focus();
      },
      capture,
    );
  }

  private currentView(): TerminalView | undefined {
    return this.current === null ? undefined : this.views.get(this.current);
  }

  /**
   * Shows the session's terminal (created and attached the first time); null shows the empty
   * state. Returns whether the shown session changed. Does not move the keyboard focus.
   */
  show(session: SessionId | null): boolean {
    this.empty.hidden = session !== null;
    if (session === this.current) return false;
    this.currentView()?.hide();
    this.current = session;
    if (session === null) return true;
    let view = this.views.get(session);
    if (!view) {
      view = new TerminalView(session, this.container, this.options, () => this.columns.mayChangeColumns(), this.look);
      this.views.set(session, view);
      view.show(); // sized before the snapshot, so main's terminal already has the window's size
      void view.attach();
    } else {
      view.show();
    }
    return true;
  }

  /**
   * Starts or ends pacing the shown terminal's column changes (a sidebar drag); the end refits
   * at once, to the final size.
   */
  setColumnPacing(pacing: boolean): void {
    this.columns.setPacing(pacing);
  }

  /** Gives every terminal this font, text size and theme (new ones too). */
  setLook(look: TerminalLook): void {
    this.look = look;
    for (const view of this.views.values()) view.setLook(look);
  }

  /** Puts the keyboard focus into the shown terminal. */
  focus(): void {
    this.currentView()?.focus();
  }

  /** Removes the views of sessions that no longer exist and brings the lock lines up to date. */
  retain(sessions: Set<SessionId>): void {
    for (const [id, view] of this.views) {
      if (sessions.has(id)) {
        view.setLocked(this.options.isLocked(id));
        continue;
      }
      view.dispose();
      this.views.delete(id);
      if (this.current === id) this.current = null;
    }
  }

  receive(message: OutputMessage): void {
    this.views.get(message.session)?.receive(message);
  }

  view(session: SessionId): TerminalView | undefined {
    return this.views.get(session);
  }
}
