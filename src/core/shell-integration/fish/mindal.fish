# Mindal shell integration for fish, installed as fish/vendor_conf.d/mindal.fish in a folder
# that Mindal puts first on XDG_DATA_DIRS. Adds OSC 133 prompt marks (A prompt start, C command
# output start, D;<exit code> command end), OSC 7 with the current folder, and puts the folder
# with the `mindal` CLI first on PATH once the user's config has run.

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
    set -g __mindal_ran 0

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

    function __mindal_preexec --on-event fish_preexec
        set -g __mindal_ran 1
        printf '\e]133;C\a'
    end

    function __mindal_postexec --on-event fish_postexec
        printf '\e]133;D;%s\a' $status
        set -g __mindal_ran 0
    end

    function __mindal_prompt --on-event fish_prompt
        __mindal_fix_path
        printf '\e]7;file://%s%s\a' $hostname (string escape --style=url -- $PWD)
        printf '\e]133;A\a'
    end
end
