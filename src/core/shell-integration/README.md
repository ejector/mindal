# Shell integration scripts

Loaded into shell sessions so Mindal knows when the prompt is ready (OSC 133 `A`), when a command
line runs and ends (OSC 133 `C`, `D;<exit code>;<nonce>`) and what that line is (OSC 633
`E;<line>;<nonce>`, escaped as VS Code does; the nonce comes in `MINDAL_NONCE`, which each script reads and unsets before the
user's startup files run, PowerShell's in the `-Command` text that loads its script, after the
profiles, never in the environment; the user's commands and their programs never get it, while
system startup files that run first (`/etc/zshenv`, Debian's `/etc/bash.bashrc`, fish `conf.d`
snippets sorted before `mindal.fish`) still see `MINDAL_NONCE`, and the process table shows
PowerShell's command line to the user's own processes; the host ignores an `E` without it, and only a `D` with it ends a restore line), follows the current folder (OSC 7) and keeps the `mindal`
CLI first on PATH after the user's startup files.
`index.ts` bundles them as text; `installShellIntegration(dir)` writes them to a folder and
`shellIntegration()` in `../shell.ts` changes a shell's arguments and environment to load them:

| Shell | Injection | Files |
| --- | --- | --- |
| zsh | `ZDOTDIR` → `<dir>/zsh`, the user's in `MINDAL_USER_ZDOTDIR` | `zsh/*.zsh` (installed as `.zshenv`, `.zprofile`, `.zshrc`, `mindal.zsh`) |
| bash | `--rcfile <dir>/bash/mindal.bash` instead of `-l` (`MINDAL_SHELL_LOGIN` etc.) | `bash/mindal.bash` |
| fish | `<dir>/fish` first on `XDG_DATA_DIRS` (vendor conf), the user's in `MINDAL_USER_XDG_DATA_DIRS` | `fish/mindal.fish` |
| PowerShell | `-NoExit -Command` that loads the script | `pwsh/mindal.ps1` |

fish and PowerShell are unverified (not available on the development machine).
