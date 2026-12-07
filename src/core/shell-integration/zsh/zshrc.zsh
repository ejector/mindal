# Mindal shell integration for zsh, installed as .zshrc: puts the user's ZDOTDIR back (so zsh
# reads their .zlogin and child shells start normally), loads the user's .zshrc, then the
# integration.
__mindal_zdotdir=$ZDOTDIR
if [[ -n ${MINDAL_USER_ZDOTDIR-} ]]; then export ZDOTDIR=$MINDAL_USER_ZDOTDIR; else unset ZDOTDIR; fi
unset MINDAL_USER_ZDOTDIR
if [[ -f ${ZDOTDIR:-$HOME}/.zshrc ]]; then
  . "${ZDOTDIR:-$HOME}/.zshrc"
fi
. "$__mindal_zdotdir/mindal.zsh"
unset __mindal_zdotdir
