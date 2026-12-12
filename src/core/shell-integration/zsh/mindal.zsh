# Mindal shell integration for zsh: OSC 133 prompt marks (A prompt start, B command start,
# C command output start, D;<exit code>;<nonce> command end), OSC 633 E with the command line and the
# session's nonce (read by .zshenv) before C (as VS Code's shell integration sends it), OSC 7 with
# the current folder, and the folder with the `mindal` CLI first on PATH after the user's startup
# files ran.
if [[ -o interactive ]] && (( ! ${+__mindal_loaded} )); then
  typeset -g __mindal_loaded=1 __mindal_ran=0

  # Puts $MINDAL_BIN first on PATH (startup files and path_helper may have reordered PATH).
  __mindal_fix_path() {
    if [[ -n ${MINDAL_BIN-} ]]; then
      path=("$MINDAL_BIN" ${path:#${(b)MINDAL_BIN}})
    fi
    return 0
  }

  # Percent-encodes a path for a file:// URL into REPLY.
  __mindal_urlencode() {
    emulate -L zsh
    setopt no_multibyte
    local s=$1 c i
    if [[ $s != *[^A-Za-z0-9/._~-]* ]]; then
      REPLY=$s
      return
    fi
    REPLY=
    for (( i = 1; i <= ${#s}; i++ )); do
      c=${s[i]}
      if [[ $c == [A-Za-z0-9/._~-] ]]; then
        REPLY+=$c
      else
        REPLY+=%${(l:2::0:)$(( [##16] #c ))}
      fi
    done
  }

  # An OSC 633 value into REPLY, escaped as VS Code does: \ → \\, ; → \x3b, bytes below 0x20 → \xNN.
  __mindal_escape() {
    emulate -L zsh
    setopt no_multibyte
    local s=$1 c i
    s=${s//\\/\\\\}
    s=${s//;/\\x3b}
    if [[ $s != *[[:cntrl:]]* ]]; then
      REPLY=$s
      return
    fi
    REPLY=
    for (( i = 1; i <= ${#s}; i++ )); do
      c=${s[i]}
      if (( #c < 32 )); then
        REPLY+=\\x${(L)${(l:2::0:)$(( [##16] #c ))}}
      else
        REPLY+=$c
      fi
    done
  }

  # First precmd hook: reports the end of the last command with its exit code.
  __mindal_precmd() {
    local ec=$?
    if (( __mindal_ran )); then
      builtin printf '\033]133;D;%s;%s\007' "$ec" "${__mindal_nonce-}"
    fi
    __mindal_ran=0
    return $ec
  }

  # Last precmd hook: the current folder, then the prompt start; B ends the prompt.
  __mindal_precmd_last() {
    local ec=$?
    __mindal_fix_path
    __mindal_urlencode "$PWD"
    builtin printf '\033]7;file://%s%s\007' "$HOST" "$REPLY"
    if [[ $PS1 != *$'\033]133;B\007'* ]]; then
      PS1+=$'%{\033]133;B\007%}'
    fi
    builtin printf '\033]133;A\007'
    return $ec
  }

  # $1 is the line as typed, also when the history keeps it out (hist_ignore_space).
  __mindal_preexec() {
    local REPLY
    __mindal_ran=1
    __mindal_escape "$1"
    builtin printf '\033]633;E;%s;%s\007\033]133;C\007' "$REPLY" "${__mindal_nonce-}"
  }

  precmd_functions=(__mindal_precmd ${precmd_functions[@]} __mindal_precmd_last)
  preexec_functions=(__mindal_preexec ${preexec_functions[@]})
  __mindal_fix_path
fi
