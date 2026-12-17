# Mindal shell integration for fish, installed as fish/vendor_conf.d/mindal.fish in a folder
# that Mindal puts first on XDG_DATA_DIRS. Adds OSC 133 prompt marks (A prompt start, C command
# output start, D;<exit code>;<nonce> command end; no B), OSC 633 E with the command line and the
# session's nonce before C (as VS Code's shell integration sends it), OSC 7 with the current
# folder, and puts the folder with the `mindal` CLI first on PATH once the user's config has run
# and at every prompt.

# The nonce sent with each command line and command end: kept in an unexported variable, so the user's commands
# and their programs never get it (conf.d snippets that fish sorts before this file still see
# MINDAL_NONCE).
if set -q MINDAL_NONCE
    set -g __mindal_nonce $MINDAL_NONCE
    set -e MINDAL_NONCE
end

# Put XDG_DATA_DIRS back so programs started from the session do not see Mindal's folder.
if set -q MINDAL_USER_XDG_DATA_DIRS
    if test -n "$MINDAL_USER_XDG_DATA_DIRS"
        set -gx XDG_DATA_DIRS "$MINDAL_USER_XDG_DATA_DIRS"
    else
        set -e XDG_DATA_DIRS
    end
    set -e MINDAL_USER_XDG_DATA_DIRS
end

if status is-interactive; and not set -q __mindal_loaded
    set -g __mindal_loaded 1

    function __mindal_fix_path
        if set -q MINDAL_BIN; and test -n "$MINDAL_BIN"
            set -l rest
            for dir in $PATH
                if test "$dir" != "$MINDAL_BIN"
                    set -a rest $dir
                end
            end
            set -gx PATH $MINDAL_BIN $rest
        end
    end

    # An OSC 633 value, escaped as VS Code does: \ → \\, ; → \x3b, bytes below 0x20 → \xNN.
    function __mindal_escape
        set -l lines
        for line in (string split -- \n $argv[1])
            set line (string replace --all -- '\\' '\\\\' $line | string replace --all -- ';' '\\x3b')
            if string match -qr '[\x01-\x1f]' -- $line
                # Not 10: the lines are split at newlines already.
                for code in (seq 1 9) (seq 11 31)
                    set -l hex (printf '%02x' $code)
                    set line (string replace --all -- (printf "\\x$hex") "\\x$hex" $line)
                end
            end
            set -a lines $line
        end
        string join -- '\\x0a' $lines
    end

    function __mindal_preexec --on-event fish_preexec
        printf '\e]633;E;%s;%s\a\e]133;C\a' (__mindal_escape $argv[1]) "$__mindal_nonce"
    end

    function __mindal_postexec --on-event fish_postexec
        printf '\e]133;D;%s;%s\a' $status "$__mindal_nonce"
    end

    function __mindal_prompt --on-event fish_prompt
        __mindal_fix_path
        printf '\e]7;file://%s%s\a' $hostname (string escape --style=url -- $PWD)
        printf '\e]133;A\a'
    end
end
