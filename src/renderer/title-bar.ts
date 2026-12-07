// The window's title bar, drawn by the page (VS Code's custom title bar): the system title bar is
// hidden on every OS (`src/main/title-bar.ts`). Left to right: on macOS the traffic lights' gap
// (dropped in full screen, where macOS hides them), off macOS the app icon; the menu slot (the
// page menu goes there); the selected session's name in the middle; Electron's window buttons
// (Windows, Linux) are drawn over the right end, outside the bar's content area (`styles.css`).
import iconUrl from '../../resources/icon.png';

export class TitleBar {
  /** Where the page menu goes (empty until it is drawn). */
  readonly menuSlot: HTMLElement;
  private readonly title: HTMLElement;

  constructor(
    private readonly element: HTMLElement,
    platform: string,
  ) {
    element.dataset.platform = platform;
    const content = document.createElement('div');
    content.className = 'titlebar-content';

    const left = document.createElement('div');
    left.className = 'titlebar-left';
    if (platform === 'darwin') {
      const lights = document.createElement('div');
      lights.className = 'titlebar-traffic-lights';
      left.appendChild(lights);
    } else {
      const icon = document.createElement('img');
      icon.className = 'titlebar-icon';
      icon.src = iconUrl;
      icon.alt = '';
      icon.draggable = false;
      left.appendChild(icon);
    }
    this.menuSlot = document.createElement('div');
    this.menuSlot.className = 'titlebar-menu';
    left.appendChild(this.menuSlot);

    this.title = document.createElement('div');
    this.title.className = 'titlebar-title';

    const right = document.createElement('div');
    right.className = 'titlebar-right';

    content.append(left, this.title, right);
    element.replaceChildren(content);
  }

  /** The text in the middle of the bar. */
  setTitle(text: string): void {
    if (this.title.textContent !== text) this.title.textContent = text;
  }

  /** In full screen macOS hides the traffic lights: the bar drops their gap. */
  setFullScreen(fullScreen: boolean): void {
    this.element.toggleAttribute('data-full-screen', fullScreen);
  }
}
