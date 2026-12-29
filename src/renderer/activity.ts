// The activity line of a sidebar row: the session's status message, shown as a dim line under
// its name in the place of the terminal title (no DOM, unit-tested). Like agterm's sidebar
// activity line, it is set only by the agent (`mindal status set … --msg`).
import type { SessionStatus } from '../core/types';

/**
 * The text of a session's activity line: '' for `idle` and for a missing or blank message;
 * otherwise the message on one line (every run of whitespace, line breaks included, one space),
 * trimmed. The row cuts it to its width with an ellipsis.
 */
export function activityText(status: SessionStatus): string {
  if (status.state === 'idle' || status.msg === null) return '';
  return status.msg.replace(/\s+/g, ' ').trim();
}
