# Mindal shell integration for zsh, installed as .zprofile: loads the user's .zprofile.
__mindal_zdotdir=$ZDOTDIR
if [[ -f ${MINDAL_USER_ZDOTDIR:-$HOME}/.zprofile ]]; then
  if [[ -n ${MINDAL_USER_ZDOTDIR-} ]]; then ZDOTDIR=$MINDAL_USER_ZDOTDIR; else unset ZDOTDIR; fi
  . "${MINDAL_USER_ZDOTDIR:-$HOME}/.zprofile"
fi
ZDOTDIR=$__mindal_zdotdir
unset __mindal_zdotdir
