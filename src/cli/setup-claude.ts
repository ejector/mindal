// Installs the Mindal skill and status hooks into the Claude Code config folder.
// Implemented in Task 11; until then `mindal setup claude` reports that nothing was installed.

export interface SetupClaudeResult {
  installed: boolean;
  message: string;
}

export async function setupClaude(): Promise<SetupClaudeResult> {
  return { installed: false, message: 'Setting up Claude Code is not available in this version yet; nothing was changed.' };
}
