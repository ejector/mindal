// The lifecycle rules of the app (`src/main/lifecycle.ts`): closing the window, the tray, the quit
// confirmation, the close questions, crash reloads and the corrupted-state notice.
import { describe, expect, it, vi } from 'vitest';
import {
  closeBehavior,
  closeHelpersQuestion,
  closeSessionQuestion,
  closeWorkspaceQuestion,
  corruptStateNotice,
  leftoversNotice,
  CrashReloads,
  quitAnswer,
  quitQuestion,
  trayIconFile,
  trayMenuTemplate,
} from '../../src/main/lifecycle';

describe('lifecycle', () => {
  it('hides the window on macOS and Windows and minimizes it on Linux', () => {
    expect(closeBehavior('darwin')).toBe('hide');
    expect(closeBehavior('win32')).toBe('hide');
    expect(closeBehavior('linux')).toBe('minimize');
  });

  it('uses a template tray image on macOS only', () => {
    expect(trayIconFile('darwin')).toBe('trayTemplate.png');
    expect(trayIconFile('win32')).toBe('tray.png');
    expect(trayIconFile('linux')).toBe('tray.png');
  });

  it('builds the tray menu: Show Mindal and Quit Mindal', () => {
    const show = vi.fn();
    const quit = vi.fn();
    const items = trayMenuTemplate({ show, quit });
    expect(items.filter((i) => i.label).map((i) => i.label)).toEqual(['Show Mindal', 'Quit Mindal']);
    const click = (id: string) => (items.find((i) => i.id === id)!.click as () => void)();
    click('show');
    expect(show).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
    click('quit');
    expect(quit).toHaveBeenCalledTimes(1);
  });

  describe('the quit question', () => {
    const TWO = [{ session: 'api', program: 'claude' }, { session: 'build', program: 'npm' }];
    /** The sentence that names the programs. */
    const programs = (running: Parameters<typeof quitQuestion>[0]): string => quitQuestion(running)!.detail.split('\n')[0]!;

    it('is asked only while programs run, and says what each answer does', () => {
      expect(quitQuestion([])).toBeNull();
      expect(quitQuestion(TWO.slice(0, 1))).toEqual({
        message: 'Quit Mindal?',
        detail:
          '"claude" is still running in session "api".\n\n' +
          'Leave Running: it goes on in the background, and you see it again when you open Mindal.\n\n' +
          'Stop: it ends now. Your sessions come back with their output when you open Mindal.',
        buttons: ['Leave Running', 'Stop', 'Cancel'],
      });
      expect(quitQuestion(TWO)).toEqual({
        message: 'Quit Mindal?',
        detail:
          'Programs are still running in 2 sessions: "api" (claude) and "build" (npm).\n\n' +
          'Leave Running: they go on in the background, and you see them again when you open Mindal.\n\n' +
          'Stop: they end now. Your sessions come back with their output when you open Mindal.',
        buttons: ['Leave Running', 'Stop', 'Cancel'],
      });
    });

    it('says that open overlays are closed, but does not ask because of them', () => {
      const { detail, ...rest } = quitQuestion(TWO)!;
      expect(quitQuestion(TWO, true)).toEqual({ ...rest, detail: `${detail}\n\nOpen overlays are closed in both cases, and their programs end.` });
      expect(quitQuestion([], true)).toBeNull();
    });

    it('names a few of many programs, and cuts long names', () => {
      const many = (count: number) => Array.from({ length: count }, (_, i) => ({ session: `agent-${i + 1}`, program: 'claude' }));
      expect(programs(many(4))).toBe(
        'Programs are still running in 4 sessions: "agent-1" (claude), "agent-2" (claude), "agent-3" (claude) and "agent-4" (claude).',
      );
      expect(programs(many(20))).toBe(
        'Programs are still running in 20 sessions: "agent-1" (claude), "agent-2" (claude), "agent-3" (claude) and 17 more.',
      );
      const long = { session: `${'x'.repeat(28)} 👩‍💻 and more`, program: 'p'.repeat(200) };
      expect(programs([long])).toBe(`"${'p'.repeat(29)}…" is still running in session "${'x'.repeat(28)}…".`);
      const longest = Array.from({ length: 200 }, () => long);
      expect(programs(longest).length).toBeLessThan(300);
    });

    it('does not claim that something runs where nobody can tell', () => {
      expect(programs([{ session: 'api', program: '' }])).toBe('A program is still running in session "api".');
      expect(programs([{ session: 'api', program: null }])).toBe('A program may still be running in session "api".');
      expect(programs([{ session: 'api', program: null }, { session: 'web', program: null }])).toBe(
        'Programs may still be running in 2 sessions: "api" and "web".',
      );
      expect(programs([...TWO, { session: 'web', program: null }])).toBe(
        'Programs are still running in 3 sessions: "api" (claude), "build" (npm) and "web".',
      );
    });

    it('says where a program may run whose session is not known yet', () => {
      const unknown = { session: null, program: null };
      expect(programs([unknown])).toBe('A program may still be running in a session that is not in the sidebar yet.');
      expect(programs([unknown, unknown])).toBe('Programs may still be running in 2 sessions that are not in the sidebar yet.');
      expect(programs([TWO[0]!, unknown])).toBe('Programs are still running in 2 sessions: "api" (claude) and one that is not in the sidebar yet.');
      expect(programs([...TWO, unknown, unknown])).toBe(
        'Programs are still running in 4 sessions: "api" (claude), "build" (npm) and 2 that are not in the sidebar yet.',
      );
      expect(programs([...TWO, ...TWO, unknown])).toBe('Programs are still running in 5 sessions: "api" (claude), "build" (npm), "api" (claude) and 2 more.');
    });

    it('leaves the programs by the default button and does nothing when it is cancelled or closed', () => {
      expect(quitQuestion(TWO)!.buttons.map((_, button) => quitAnswer(button))).toEqual(['leave', 'stop', null]);
      // Each question gets its own list of buttons.
      expect(quitQuestion(TWO)!.buttons).not.toBe(quitQuestion(TWO)!.buttons);
    });
  });

  it('asks before closing a session, naming what runs in it', () => {
    expect(closeSessionQuestion('shell', 'claude')).toEqual({
      message: 'Close session "shell"?',
      detail: '"claude" is still running.',
      buttons: ['Close', 'Cancel'],
    });
    expect(closeSessionQuestion('shell', '')).toEqual({
      message: 'Close session "shell"?',
      detail: 'A program is still running.',
      buttons: ['Close', 'Cancel'],
    });
    expect(closeSessionQuestion('shell', null).detail).toBe('A program may still be running.');
  });

  it('asks before closing a workspace, naming the sessions and what runs in them', () => {
    expect(closeWorkspaceQuestion('main', [{ session: 'agent', program: 'claude' }], 1)).toEqual({
      message: 'Close workspace "main"?',
      detail: '"claude" is still running in session "agent".',
      buttons: ['Close', 'Cancel'],
    });
    expect(closeWorkspaceQuestion('main', [{ session: 'agent', program: '' }], 1).detail).toBe(
      'A program is still running in session "agent".',
    );
    expect(
      closeWorkspaceQuestion('main', [
        { session: 'agent', program: 'claude' },
        { session: 'build', program: 'npm' },
      ], 2),
    ).toEqual({
      message: 'Close workspace "main"?',
      detail: 'Programs are still running in 2 sessions: "agent" (claude), "build" (npm).',
      buttons: ['Close', 'Cancel'],
    });
    expect(
      closeWorkspaceQuestion('main', [
        { session: 'agent', program: '' },
        { session: 'build', program: 'npm' },
        { session: 'ssh', program: 'ssh' },
      ], 3).detail,
    ).toBe('Programs are still running in 3 sessions: "agent", "build" (npm), "ssh" (ssh).');
    const [first, second] = [{ session: 'agent', program: null }, { session: 'build', program: null }];
    expect(closeWorkspaceQuestion('main', [first], 1).detail).toBe('A program may still be running in session "agent".');
    expect(closeWorkspaceQuestion('main', [first, second], 2).detail).toBe('Programs may still be running in 2 sessions: "agent", "build".');
    expect(closeWorkspaceQuestion('main', [first, { ...second, program: 'npm' }], 2).detail).toBe('Programs are still running in 2 sessions: "agent", "build" (npm).');
  });

  it('asks before closing a workspace where nothing runs, without saying a program runs', () => {
    expect(closeWorkspaceQuestion('main', [], 0)).toEqual({
      message: 'Close workspace "main"?',
      detail: 'The workspace has no sessions.',
      buttons: ['Close', 'Cancel'],
    });
    expect(closeWorkspaceQuestion('main', [], 1).detail).toBe('Its session will be closed.');
    expect(closeWorkspaceQuestion('main', [], 3).detail).toBe('Its 3 sessions will be closed.');
  });

  it('asks before closing a session with helpers whether to close them too', () => {
    const buttons = ['Close All', 'Close Only This Session', 'Cancel'];
    expect(closeHelpersQuestion('lead', 3, [])).toEqual({
      message: 'Close session "lead"?',
      detail: 'This session has 3 helper sessions. Close them too?',
      buttons,
    });
    expect(closeHelpersQuestion('lead', 1, [])).toEqual({
      message: 'Close session "lead"?',
      detail: 'This session has 1 helper session. Close it too?',
      buttons,
    });
    // Programs that run in the session or its helpers follow, worded as the workspace question.
    expect(closeHelpersQuestion('lead', 2, [{ session: 'agent', program: 'claude' }])).toEqual({
      message: 'Close session "lead"?',
      detail: 'This session has 2 helper sessions. Close them too?\n\n"claude" is still running in session "agent".',
      buttons,
    });
    expect(closeHelpersQuestion('lead', 1, [{ session: 'lead', program: '' }]).detail).toBe(
      'This session has 1 helper session. Close it too?\n\nA program is still running in session "lead".',
    );
    expect(
      closeHelpersQuestion('lead', 2, [
        { session: 'lead', program: 'claude' },
        { session: 'build', program: 'npm' },
        { session: 'agent', program: '' },
      ]).detail,
    ).toBe(
      'This session has 2 helper sessions. Close them too?\n\n' +
        'Programs are still running in 3 sessions: "lead" (claude), "build" (npm), "agent".',
    );
    // Each question gets its own list of buttons.
    expect(closeHelpersQuestion('lead', 1, []).buttons).not.toBe(closeHelpersQuestion('lead', 1, []).buttons);
  });

  it('reloads a crashed window at most three times a minute', () => {
    const crashes = new CrashReloads();
    expect(crashes.shouldReload(0)).toBe(true);
    expect(crashes.shouldReload(1_000)).toBe(true);
    expect(crashes.shouldReload(2_000)).toBe(true);
    expect(crashes.shouldReload(3_000)).toBe(false);
    // A minute after the first crash, one more reload is allowed.
    expect(crashes.shouldReload(60_000)).toBe(true);
    expect(crashes.shouldReload(60_500)).toBe(false);
  });

  it('says where the corrupted state was kept', () => {
    expect(corruptStateNotice('/data/state.json.corrupt-20261207-153012')).toBe(
      'The saved state was corrupted and has been reset. A copy was kept at /data/state.json.corrupt-20261207-153012.',
    );
  });

  it('says that programs may still be running when nobody can tell', () => {
    expect(leftoversNotice('Cannot tell which sessions are still running: EACCES')).toBe(
      'Cannot tell which sessions are still running: EACCES. Programs that an earlier Mindal started may still be running.',
    );
  });
});
