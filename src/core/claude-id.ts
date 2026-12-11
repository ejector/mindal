// Claude Code's session ids: a UUID, the name of the conversation's `.jsonl` file. No Node APIs.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a value is a Claude session id (a UUID, either case). */
export function isClaudeSessionId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}
