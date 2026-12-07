// The shell-integration scripts, bundled as text and written to a folder at startup
// (`installShellIntegration`), where the injected shells load them from.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import bash from './bash/mindal.bash?raw';
import fish from './fish/mindal.fish?raw';
import pwsh from './pwsh/mindal.ps1?raw';
import zshIntegration from './zsh/mindal.zsh?raw';
import zprofile from './zsh/zprofile.zsh?raw';
import zshenv from './zsh/zshenv.zsh?raw';
import zshrc from './zsh/zshrc.zsh?raw';

/** Files of the installed folder (relative paths with `/`) and their content. */
export const SHELL_INTEGRATION_FILES: Readonly<Record<string, string>> = {
  'zsh/.zshenv': zshenv,
  'zsh/.zprofile': zprofile,
  'zsh/.zshrc': zshrc,
  'zsh/mindal.zsh': zshIntegration,
  'bash/mindal.bash': bash,
  // XDG_DATA_DIRS gets `<dir>/fish`; fish loads `<data dir>/fish/vendor_conf.d/*.fish`.
  'fish/fish/vendor_conf.d/mindal.fish': fish,
  'pwsh/mindal.ps1': pwsh,
};

/** Writes the scripts into `dir` (files whose content already matches are left alone). */
export function installShellIntegration(dir: string): void {
  for (const [relative, content] of Object.entries(SHELL_INTEGRATION_FILES)) {
    const file = join(dir, ...relative.split('/'));
    try {
      if (readFileSync(file, 'utf8') === content) continue;
    } catch {
      // Missing: written below.
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
