// The app settings (`settings.yaml`) as the window applies them: the CSS variables they set on
// `:root` and the message their problems show. No DOM.
import type { AppSettings, SettingsState } from '../core/types';

/** The CSS variables (`--name`, value) the settings set on `:root`. */
export function settingsProperties(values: AppSettings): [string, string][] {
  return [
    ['--session-bar-height', `${values.bar.height}px`],
    ['--session-bar-font-size', `${values.bar['font-size']}px`],
    ['--session-bar-color', values.bar.color],
  ];
}

/** The message the window shows for the settings file's problems, one per line; null when there are none. */
export function settingsMessage(state: SettingsState): string | null {
  return state.errors.length === 0 ? null : state.errors.join('\n');
}
