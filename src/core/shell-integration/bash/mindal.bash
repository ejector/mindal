# Mindal shell integration for bash. Mindal starts bash with `--rcfile` pointing here instead of
# `-l`, so this file first loads the user's startup files the way bash would have, then adds
# OSC 133 prompt marks (A prompt start, B command start, C command output start, D;<exit code>;<nonce>
# command end), OSC 633 E with the command line and the session's nonce before C (as VS Code's
# shell integration sends it), OSC 7 with the current folder, and puts the folder with the `mindal`
# CLI first on PATH after the user's startup files ran. Works with bash 3.2 (macOS) and later.
# The nonce (MINDAL_NONCE) is read and unset before the user's startup files run, so they, the
# user's commands and their programs never get it (a system bashrc that bash reads before the
# --rcfile file, as Debian's /etc/bash.bashrc, still sees it).
if [ -n "${MINDAL_NONCE-}" ]; then __mindal_nonce=$MINDAL_NONCE; fi
unset MINDAL_NONCE
__mindal_login=${MINDAL_SHELL_LOGIN-}
__mindal_noprofile=${MINDAL_SHELL_NOPROFILE-}
__mindal_norc=${MINDAL_SHELL_NORC-}
unset MINDAL_SHELL_LOGIN MINDAL_SHELL_NOPROFILE MINDAL_SHELL_NORC
if [ -n "$__mindal_login" ]; then
  if [ -z "$__mindal_noprofile" ]; then
    # What `bash -l` reads: /etc/profile, then the first of these that exists.
    if [ -r /etc/profile ]; then . /etc/profile; fi
    if [ -r ~/.bash_profile ]; then . ~/.bash_profile
    elif [ -r ~/.bash_login ]; then . ~/.bash_login
    elif [ -r ~/.profile ]; then . ~/.profile
    fi
  fi
elif [ -z "$__mindal_norc" ]; then
  # bash itself has already read the system-wide rc file (e.g. /etc/bash.bashrc): `--rcfile`
  # replaces only ~/.bashrc.
  if [ -r ~/.bashrc ]; then . ~/.bashrc; fi
fi
unset __mindal_login __mindal_noprofile __mindal_norc

if [ -z "${__mindal_loaded-}" ]; then
  __mindal_loaded=1
  __mindal_ran=0
  __mindal_at_prompt=0
  __mindal_ec=0
  __mindal_prompt_hist=

  # Puts $MINDAL_BIN first on PATH (startup files and path_helper may have reordered PATH). Under
  # MSYS (Git Bash) or Cygwin, MINDAL_BIN is a Windows path (C:\…) while PATH holds POSIX ones:
  # the folder goes on PATH as `cygpath -u` gives it (converted once per value; MINDAL_BIN itself
  # stays as it is for the Windows programs that read it).
  __mindal_fix_path() {
    if [ -n "${MINDAL_BIN-}" ]; then
      if [ "$MINDAL_BIN" != "${__mindal_bin_of-}" ]; then
        __mindal_bin_of=$MINDAL_BIN
        __mindal_bin=$MINDAL_BIN
        case "$MINDAL_BIN" in
          [A-Za-z]:[\\/]*)
            if command -v cygpath >/dev/null 2>&1; then
              __mindal_bin=$(cygpath -u "$MINDAL_BIN" 2>/dev/null) || __mindal_bin=
              if [ -z "$__mindal_bin" ]; then __mindal_bin=$MINDAL_BIN; fi
            fi
            ;;
        esac
      fi
      local p=":$PATH:"
      while :; do
        case "$p" in
          *":$__mindal_bin:"*) p=${p/":$__mindal_bin:"/:} ;;
          *) break ;;
        esac
      done
      p=${p#:}
      p=${p%:}
      PATH="$__mindal_bin${p:+:$p}"
    fi
  }

  # Percent-encodes a path for a file:// URL into __mindal_reply.
  __mindal_urlencode() {
    local LC_ALL=C s=$1 out= c n i
    case "$s" in
      *[!A-Za-z0-9/._~-]*) ;;
      *) __mindal_reply=$s; return ;;
    esac
    for (( i = 0; i < ${#s}; i++ )); do
      c=${s:i:1}
      case "$c" in
        [A-Za-z0-9/._~-]) out=$out$c ;;
        *)
          printf -v n '%d' "'$c"
          printf -v c '%%%02X' $(( (n + 256) % 256 ))
          out=$out$c
          ;;
      esac
    done
    __mindal_reply=$out
  }

  # An OSC 633 value into __mindal_reply, escaped as VS Code does: \ → \\, ; → \x3b, bytes below
  # 0x20 → \xNN. The replacements are quoted: bash 5.2's patsub_replacement leaves them alone then.
  __mindal_escape() {
    local LC_ALL=C s=$1 out= c n i b='\' bb='\\' sc='\x3b'
    s=${s//"$b"/"$bb"}
    s=${s//;/"$sc"}
    case "$s" in
      *[[:cntrl:]]*) ;;
      *) __mindal_reply=$s; return ;;
    esac
    for (( i = 0; i < ${#s}; i++ )); do
      c=${s:i:1}
      case "$c" in
        [[:cntrl:]])
          printf -v n '%d' "'$c"
          if (( n >= 0 && n < 32 )); then printf -v c '\\x%02x' "$n"; fi
          ;;
      esac
      out=$out$c
    done
    __mindal_reply=$out
  }

  # The last history entry: its number into __mindal_hist_num (empty without history) and its
  # text into __mindal_hist_text.
  __mindal_history() {
    local h
    h=$(HISTTIMEFORMAT= builtin history 1 2>/dev/null)
    h=${h#"${h%%[![:space:]]*}"}
    __mindal_hist_num=${h%%[!0-9]*}
    h=${h#"$__mindal_hist_num"}
    h=${h#\*}
    __mindal_hist_text=${h#  }
  }

  # Runs first in PROMPT_COMMAND: reports the end of the last command with its exit code.
  __mindal_prompt_start() {
    __mindal_ec=$?
    if [ "$__mindal_ran" = 1 ]; then
      printf '\033]133;D;%s;%s\007' "$__mindal_ec" "${__mindal_nonce-}"
    fi
    __mindal_ran=0
    return $__mindal_ec
  }

  # Runs last in PROMPT_COMMAND: the current folder, then the prompt start; B ends the prompt.
  __mindal_prompt_end() {
    __mindal_fix_path
    __mindal_urlencode "$PWD"
    printf '\033]7;file://%s%s\007' "${HOSTNAME-}" "$__mindal_reply"
    __mindal_history
    __mindal_prompt_hist=$__mindal_hist_num
    case "$PS1" in
      *'\[\033]133;B\007\]'*) ;;
      *) PS1=$PS1'\[\033]133;B\007\]' ;;
    esac
    printf '\033]133;A\007'
    __mindal_at_prompt=1
    return $__mindal_ec
  }

  # DEBUG trap: the first command after a prompt starts the command's output. bash does not run
  # the trap for a line that is only a compound command such as `( … )`: then E, C and D are
  # missing. The command line is the history's last entry when the line added one (its number
  # changed since the prompt), as typed; else (a line kept out of the history: ignorespace,
  # ignoredups, history off) only the simple command that runs, with aliases expanded.
  __mindal_preexec() {
    if [ "$__mindal_at_prompt" = 1 ]; then
      __mindal_at_prompt=0
      if [ "$BASH_COMMAND" != __mindal_prompt_start ] && [ -z "${COMP_LINE-}" ]; then
        __mindal_ran=1
        local line=$BASH_COMMAND
        __mindal_history
        if [ "$__mindal_hist_num" != "$__mindal_prompt_hist" ]; then line=$__mindal_hist_text; fi
        __mindal_escape "$line"
        printf '\033]633;E;%s;%s\007\033]133;C\007' "$__mindal_reply" "${__mindal_nonce-}"
      fi
    fi
  }

  # bash >= 5.1 also runs every element of a PROMPT_COMMAND array: then add mindal's functions as
  # the first and last elements.
  __mindal_pc_array=
  if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
    case "$(declare -p PROMPT_COMMAND 2>/dev/null)" in
      'declare -a'*) __mindal_pc_array=1 ;;
    esac
  fi
  if [ -n "$__mindal_pc_array" ]; then
    PROMPT_COMMAND=(__mindal_prompt_start "${PROMPT_COMMAND[@]}" __mindal_prompt_end)
  else
    PROMPT_COMMAND=$'__mindal_prompt_start\n'"${PROMPT_COMMAND-}"$'\n__mindal_prompt_end'
  fi
  unset __mindal_pc_array
  # Keep a DEBUG trap the user's files set (e.g. bash-preexec): then C and D are not reported.
  if [ -z "$(trap -p DEBUG)" ]; then
    trap '__mindal_preexec' DEBUG
  fi
  __mindal_fix_path
fi
