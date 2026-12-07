// The line at the bottom of a session an agent has locked: "Session locked by an agent. Press
// Enter to unlock". Main drops the user's input to a locked session (Enter unlocks it); the line
// says so, and flashes when the user types anything else (`flashesLockLine` in `shortcuts.ts`).

export const LOCK_TEXT = 'Session locked by an agent. Press Enter to unlock';

export class LockLine {
  readonly element: HTMLDivElement;

  constructor(container: HTMLElement) {
    this.element = document.createElement('div');
    this.element.className = 'lock-line';
    this.element.setAttribute('role', 'status');
    this.element.textContent = LOCK_TEXT;
    this.element.hidden = true;
    // Animation end clears the flash, so the next key flashes it again.
    this.element.addEventListener('animationend', () => this.element.classList.remove('flash'));
    container.appendChild(this.element);
  }

  get shown(): boolean {
    return !this.element.hidden;
  }

  set(locked: boolean): void {
    if (this.element.hidden === !locked) return;
    this.element.hidden = !locked;
    if (!locked) this.element.classList.remove('flash');
  }

  /** Highlights the line (a key was typed into the locked session). */
  flash(): void {
    if (this.element.hidden) return;
    this.element.classList.remove('flash');
    void this.element.offsetWidth; // restart the animation
    this.element.classList.add('flash');
  }
}
