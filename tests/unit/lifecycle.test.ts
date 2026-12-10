// The lifecycle rules of the app (`src/main/lifecycle.ts`): closing the window, the tray, the quit
// confirmation, crash reloads and the corrupted-state notice.
import { describe, expect, it, vi } from "vitest";
import {
  closeBehavior,
  closeSessionQuestion,
  closeWorkspaceQuestion,
  corruptStateNotice,
  CrashReloads,
  quitConfirmMessage,
  trayIconFile,
  trayMenuTemplate,
} from "../../src/main/lifecycle";

describe("lifecycle", () => {
  it("hides the window on macOS and Windows and minimizes it on Linux", () => {
    expect(closeBehavior("darwin")).toBe("hide");
    expect(closeBehavior("win32")).toBe("hide");
    expect(closeBehavior("linux")).toBe("minimize");
  });

  it("uses a template tray image on macOS only", () => {
    expect(trayIconFile("darwin")).toBe("trayTemplate.png");
    expect(trayIconFile("win32")).toBe("tray.png");
    expect(trayIconFile("linux")).toBe("tray.png");
  });

  it("builds the tray menu: Show Mindal and Quit Mindal", () => {
    const show = vi.fn();
    const quit = vi.fn();
    const items = trayMenuTemplate({ show, quit });
    expect(items.filter((i) => i.label).map((i) => i.label)).toEqual([
      "Show Mindal",
      "Quit Mindal",
    ]);
    const click = (id: string) =>
      (items.find((i) => i.id === id)!.click as () => void)();
    click("show");
    expect(show).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
    click("quit");
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it("asks before quitting only while sessions are running", () => {
    expect(quitConfirmMessage(0)).toBeNull();
    expect(quitConfirmMessage(1)).toBe("1 session is running. Quit?");
    expect(quitConfirmMessage(3)).toBe("3 sessions are running. Quit?");
  });

  it("asks before closing a session, naming what runs in it", () => {
    expect(closeSessionQuestion("shell", "claude")).toEqual({
      message: 'Close session "shell"?',
      detail: '"claude" is still running.',
    });
    expect(closeSessionQuestion("shell", "")).toEqual({
      message: 'Close session "shell"?',
      detail: "A program is still running.",
    });
  });

  it("asks before closing a workspace, naming the sessions and what runs in them", () => {
    expect(
      closeWorkspaceQuestion(
        "main",
        [{ session: "agent", program: "claude" }],
        1,
      ),
    ).toEqual({
      message: 'Close workspace "main"?',
      detail: '"claude" is still running in session "agent".',
    });
    expect(
      closeWorkspaceQuestion("main", [{ session: "agent", program: "" }], 1)
        .detail,
    ).toBe('A program is still running in session "agent".');
    expect(
      closeWorkspaceQuestion(
        "main",
        [
          { session: "agent", program: "claude" },
          { session: "build", program: "npm" },
        ],
        2,
      ),
    ).toEqual({
      message: 'Close workspace "main"?',
      detail:
        'Programs are still running in 2 sessions: "agent" (claude), "build" (npm).',
    });
    expect(
      closeWorkspaceQuestion(
        "main",
        [
          { session: "agent", program: "" },
          { session: "build", program: "npm" },
          { session: "ssh", program: "ssh" },
        ],
        3,
      ).detail,
    ).toBe(
      'Programs are still running in 3 sessions: "agent", "build" (npm), "ssh" (ssh).',
    );
  });

  it("asks before closing a workspace where nothing runs, without saying a program runs", () => {
    expect(closeWorkspaceQuestion("main", [], 0)).toEqual({
      message: 'Close workspace "main"?',
      detail: "The workspace has no sessions.",
    });
    expect(closeWorkspaceQuestion("main", [], 1).detail).toBe(
      "Its session will be closed.",
    );
    expect(closeWorkspaceQuestion("main", [], 3).detail).toBe(
      "Its 3 sessions will be closed.",
    );
  });

  it("reloads a crashed window at most three times a minute", () => {
    const crashes = new CrashReloads();
    expect(crashes.shouldReload(0)).toBe(true);
    expect(crashes.shouldReload(1_000)).toBe(true);
    expect(crashes.shouldReload(2_000)).toBe(true);
    expect(crashes.shouldReload(3_000)).toBe(false);
    // A minute after the first crash, one more reload is allowed.
    expect(crashes.shouldReload(60_000)).toBe(true);
    expect(crashes.shouldReload(60_500)).toBe(false);
  });

  it("says where the corrupted state was kept", () => {
    expect(corruptStateNotice("/data/state.json.corrupt-20261207-153012")).toBe(
      "The saved state was corrupted and has been reset. A copy was kept at /data/state.json.corrupt-20261207-153012.",
    );
  });
});
