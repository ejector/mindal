// The settings window's page: the settings file's path and an "Open settings.yaml" button, the
// file's problems that are about no one setting, then the settings in groups, a control each
// (`settings-form.ts` describes them). A change is written at once through `app.setSetting`; the
// page shows the file again on every `settings.changed`, and on window focus (new theme files).
// A field being edited keeps its text; a refused checkbox, status or theme choice goes back to the
// file's value; refused typed text stays with the reason.
import './settings.css';
import { NOTIFY_STATUSES } from '../core/settings-table';
import { isHexColor } from '../core/types';
import type { SettingsPageState } from '../preload/messages';
import {
  confirmWrite,
  fieldText,
  problemsByKey,
  refusalOutdated,
  SETTINGS_FORM,
  STATUS_LABELS,
  themeChoices,
  valueText,
  fullHex,
  type FieldInput,
  type FormField,
  type ThemeChoice,
} from './settings-form';
import { commandFor } from './shortcuts';

const api = window.mindal;
const root = document.getElementById('settings')!;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A field's control: what it shows and what it sends. */
interface Control {
  /** The control's row. */
  element: HTMLElement;
  /** The control's value as text, compared with the value last shown from the file. */
  text(): string;
  /** What the control sends (`valueText` turns it into the setting's text form). */
  input(): FieldInput;
  /** Shows a value from the file (`fieldText`'s form). */
  put(text: string): void;
  /** Whether the user is changing the value right now (focused, with text not yet sent). */
  editing(shown: string): boolean;
  /** Whether a `change` is still to come for the typed text (it differs from the text at focus or at the last `change`). */
  changePending(): boolean;
  /** A refused checkbox, status or theme choice goes back to the file's value; refused typed text stays. */
  revertOnReject: boolean;
  /** The theme list (the theme control only). */
  setChoices?(choices: ThemeChoice[]): void;
}

/** One setting on the page: its label, description, control and error line. */
class FieldView {
  readonly element: HTMLElement;
  /** The file's value as the control shows it, when last put into the control. */
  private shown = '';
  /** The file's latest value (put once the field is no longer being edited). */
  private latest = '';
  /** The text of a write still waiting for its answer. */
  private sending: string | null = null;
  /** The reason the last value sent was refused. */
  private rejected: string | null = null;
  /** The file's problems with this setting. */
  private problems: string[] = [];
  /** The value shown was confirmed (written unchanged) since the problems were last shown. */
  private confirmed = false;
  /**
   * The control's text was refused only because the file could not be written, and the file is
   * fixed: the file's value goes back into the control once it is not being edited.
   */
  private outdated = false;
  private readonly errorLine: HTMLElement;
  private readonly control: Control;

  constructor(readonly field: FormField) {
    this.element = element('div', 'field');
    this.element.dataset.key = field.key;
    const id = `field-${field.key.replace('.', '-')}`;
    let label: HTMLElement;
    if (field.kind === 'statuses') {
      // Several boxes: the name labels their group, not one of them.
      label = element('div', 'field-label', field.label);
      label.id = `${id}-label`;
    } else {
      const forControl = element('label', 'field-label', field.label);
      forControl.htmlFor = id;
      label = forControl;
    }
    this.control = makeControl(this, id);
    this.errorLine = element('div', 'field-error');
    this.errorLine.setAttribute('role', 'alert');
    // A checkbox's description is its own label.
    if (field.kind === 'checkbox') this.element.append(label, this.control.element, this.errorLine);
    else this.element.append(label, element('div', 'field-description', field.description), this.control.element, this.errorLine);
  }

  /**
   * The file's value, its problems with this setting and those about the file (`general`); the
   * control takes the value unless it is being edited.
   */
  update(text: string, problems: string[], general: readonly string[], choices: ThemeChoice[] | null): void {
    if (choices) this.control.setChoices?.(choices);
    this.latest = text;
    if (problems.join('\n') !== this.problems.join('\n')) {
      this.problems = problems;
      this.confirmed = false;
    }
    if (this.rejected !== null && refusalOutdated(this.rejected, general, this.field.key)) {
      this.rejected = null;
      this.outdated = true;
    }
    this.sync();
    this.showErrors();
  }

  /** The file's latest value into the control, unless it is shown already or being edited. */
  sync(): void {
    if ((this.latest === this.shown && !this.outdated) || this.control.editing(this.shown)) return;
    this.shown = this.latest;
    this.outdated = false;
    this.control.put(this.latest);
    this.rejected = null;
    this.showErrors();
  }

  /** Writes the control's value (its `change`); `fix`: written to fix the problem shown (`confirm`). */
  async commit(fix = false): Promise<void> {
    this.outdated = false;
    const problems = this.problems;
    const text = this.control.text();
    const value = valueText(this.field, this.control.input());
    this.sending = text;
    try {
      await api.invoke('app.setSetting', { key: this.field.key, value });
      // Saved: `settings.changed` brings the file's value (normalized) and its problems.
      this.shown = text;
      this.rejected = null;
      // Confirmed only once written (a refused fix can be confirmed again with Enter), and only
      // while the problems are those it fixed (`update` replaces them when they change).
      if (fix && this.problems === problems) this.confirmed = true;
    } catch (error) {
      this.rejected = errorText(error);
      if (this.control.revertOnReject) this.control.put(this.shown);
    } finally {
      if (this.sending === text) this.sending = null;
    }
    this.showErrors();
  }

  /**
   * Enter, or the focus moving to another field, when no `change` is coming: writes text the file
   * does not hold (refused before, or kept while the file was fixed), or the value shown when the
   * field shows a problem (the default in use), which fixes the file; nothing for text being
   * written already (`confirmWrite`).
   */
  confirm(): void {
    const write = confirmWrite({
      text: this.control.text(),
      shown: this.shown,
      sending: this.sending,
      changePending: this.control.changePending(),
      unconfirmedProblems: this.problems.length > 0 && !this.confirmed,
    });
    if (write === 'none') return;
    void this.commit(write === 'fix');
  }

  private showErrors(): void {
    const lines = this.rejected === null ? this.problems : [this.rejected, ...this.problems];
    const text = lines.join('\n');
    // Unchanged text is not written again: a screen reader would read the alert once more.
    if (this.errorLine.textContent !== text) this.errorLine.textContent = text;
    this.element.classList.toggle('invalid', lines.length > 0);
  }
}

/** A text input that writes on `change` (Enter or leaving it), and on Enter what `confirm` writes. */
interface TextInput {
  input: HTMLInputElement;
  /** Whether a `change` is still to come: the text differs from the text at focus or at the last `change`. */
  changePending(): boolean;
}

function textInput(view: FieldView, id: string): TextInput {
  const input = element('input', 'field-input');
  input.type = 'text';
  input.id = id;
  input.spellcheck = false;
  input.autocomplete = 'off';
  let base = '';
  input.addEventListener('focus', () => (base = input.value));
  input.addEventListener('change', () => {
    base = input.value;
    void view.commit();
  });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) view.confirm();
  });
  input.addEventListener('blur', (event) => {
    // Confirmed only when the focus moves to another field: not when the window loses the focus
    // (to the editor, say; the input stays the active element), nor on a click elsewhere such as
    // "Open settings.yaml", or a hand-written value would be overwritten.
    const next = event.relatedTarget;
    if (next instanceof Element && next.closest('.field') !== null && !view.element.contains(next)) view.confirm();
    view.sync();
  });
  return { input, changePending: () => input.value !== base };
}

function focusedWithChange(input: HTMLElement, value: string, shown: string): boolean {
  return document.activeElement === input && value !== shown;
}

function makeControl(view: FieldView, id: string): Control {
  const field = view.field;
  const row = element('div', 'field-control');
  switch (field.kind) {
    case 'number':
    case 'text': {
      const { input, changePending } = textInput(view, id);
      // A number field is a text field: `type=number` gives '' for text that is not a number,
      // so its refusal could not show what was typed. The range shows the limits.
      if (field.kind === 'number') {
        input.classList.add('field-number');
        input.inputMode = 'numeric';
      }
      row.append(input);
      if (field.range) row.append(element('span', 'field-range', field.range));
      return {
        element: row,
        text: () => input.value,
        input: () => input.value,
        put: (text) => (input.value = text),
        editing: (shown) => focusedWithChange(input, input.value, shown),
        changePending,
        revertOnReject: false,
      };
    }
    case 'color': {
      // A picker and the hex text next to it; the picker writes when it closes (`change`), and
      // only then puts its colour into the hex text (a cancelled picker leaves the file's).
      const picker = element('input', 'field-color');
      picker.type = 'color';
      picker.setAttribute('aria-label', `${field.label} picker`);
      const { input: hex, changePending } = textInput(view, id);
      hex.classList.add('field-hex');
      picker.addEventListener('change', () => {
        hex.value = picker.value;
        void view.commit();
      });
      picker.addEventListener('blur', () => view.sync());
      hex.addEventListener('input', () => {
        if (isHexColor(hex.value.trim())) picker.value = fullHex(hex.value.trim());
      });
      row.append(picker, hex);
      if (field.range) row.append(element('span', 'field-range', field.range));
      return {
        element: row,
        text: () => hex.value,
        input: () => hex.value,
        put: (text) => {
          hex.value = text;
          if (isHexColor(text)) picker.value = fullHex(text);
        },
        editing: (shown) => focusedWithChange(hex, hex.value, shown) || focusedWithChange(picker, picker.value, shown),
        changePending,
        revertOnReject: false,
      };
    }
    case 'checkbox': {
      const label = element('label', 'field-check');
      const box = element('input');
      box.type = 'checkbox';
      box.id = id;
      box.addEventListener('change', () => void view.commit());
      label.append(box, element('span', 'field-description', field.description));
      row.append(label);
      return {
        element: row,
        text: () => String(box.checked),
        input: () => box.checked,
        put: (text) => (box.checked = text === 'true'),
        editing: () => false,
        changePending: () => false,
        revertOnReject: true,
      };
    }
    case 'statuses': {
      row.setAttribute('role', 'group');
      row.setAttribute('aria-labelledby', `${id}-label`);
      const boxes = NOTIFY_STATUSES.map((status) => {
        const label = element('label', 'field-check');
        const box = element('input');
        box.type = 'checkbox';
        box.value = status;
        box.addEventListener('change', () => void view.commit());
        label.append(box, element('span', undefined, STATUS_LABELS[status]));
        row.append(label);
        return box;
      });
      const checked = (): string[] => boxes.filter((box) => box.checked).map((box) => box.value);
      return {
        element: row,
        text: () => checked().join(', '),
        input: checked,
        put: (text) => {
          const statuses = text.split(',').map((item) => item.trim());
          for (const box of boxes) box.checked = statuses.includes(box.value);
        },
        editing: () => false,
        changePending: () => false,
        revertOnReject: true,
      };
    }
    case 'theme': {
      const select = element('select', 'field-select');
      select.id = id;
      select.addEventListener('change', () => void view.commit());
      row.append(select);
      let shownChoices = '';
      return {
        element: row,
        text: () => select.value,
        input: () => select.value,
        put: (text) => (select.value = text),
        editing: () => false,
        changePending: () => false,
        revertOnReject: true,
        setChoices: (choices) => {
          const key = JSON.stringify(choices);
          if (key === shownChoices) return;
          shownChoices = key;
          const value = select.value;
          select.replaceChildren(
            ...choices.map((choice) => {
              const option = element('option', undefined, choice.label);
              option.value = choice.value;
              return option;
            }),
          );
          select.value = value;
        },
      };
    }
  }
}

// The page: the file's row, its problems, the groups.
const pathText = element('code', 'settings-path');
pathText.id = 'settings-path';
const openButton = element('button', 'settings-open', 'Open settings.yaml');
openButton.id = 'settings-open';
openButton.type = 'button';
const openError = element('div', 'settings-open-error');
openError.id = 'settings-open-error';
openError.setAttribute('role', 'alert');
const fileProblems = element('ul', 'settings-problems');
fileProblems.id = 'settings-problems';
fileProblems.setAttribute('role', 'alert');

const header = element('header', 'settings-file');
const fileRow = element('div', 'settings-file-row');
fileRow.append(pathText, openButton);
header.append(fileRow, openError, fileProblems);
root.append(header);

const views: FieldView[] = [];
for (const group of SETTINGS_FORM) {
  const section = element('section', 'settings-group');
  section.append(element('h2', 'settings-group-title', group.title));
  for (const field of group.fields) {
    const view = new FieldView(field);
    views.push(view);
    section.append(view.element);
  }
  root.append(section);
}

openButton.addEventListener('click', () => {
  openError.textContent = '';
  api.invoke('app.openSettingsFile').catch((error: unknown) => (openError.textContent = errorText(error)));
});

function show(settings: SettingsPageState): void {
  pathText.textContent = settings.path;
  pathText.title = settings.path;
  const problems = problemsByKey(settings.problems);
  showFileProblems(problems.general);
  for (const view of views) {
    const { field } = view;
    const value = field.spec.get(settings.state.values);
    const choices = field.kind === 'theme' ? themeChoices(settings.themes, String(value)) : null;
    view.update(fieldText(field, value), problems.byKey.get(field.key) ?? [], problems.general, choices);
  }
}

/** The file's problems at the top, written only when they changed (the list is an alert). */
let shownFileProblems: string | null = null;
function showFileProblems(lines: readonly string[]): void {
  const key = JSON.stringify(lines);
  if (key === shownFileProblems) return;
  shownFileProblems = key;
  fileProblems.replaceChildren(...lines.map((text) => element('li', undefined, text)));
}

// Only the newest answer is shown: one asked earlier may hold an older file.
let asked = 0;
async function refresh(): Promise<void> {
  const number = ++asked;
  try {
    const settings = await api.invoke<SettingsPageState>('app.settings');
    if (number === asked) show(settings);
  } catch (error) {
    if (number === asked) showFileProblems([errorText(error)]);
  }
}

api.onEvent((message) => {
  if (message.event === 'settings.changed') void refresh();
});
window.addEventListener('focus', () => void refresh());

// Keys: Cmd/Ctrl+, opens this window, which is open already; on macOS Cmd+W closes it (the menu
// does so too for a real key press; the page catches the key, as the main window catches its
// shortcuts, so a test's key press works as well).
window.addEventListener(
  'keydown',
  (event) => {
    const command = commandFor(event, api.platform)?.command;
    if (command === 'settings.open') {
      event.preventDefault();
      event.stopPropagation();
    } else if (command === 'session.close' && api.platform === 'darwin') {
      event.preventDefault();
      event.stopPropagation();
      window.close();
    }
  },
  true,
);

void refresh();
