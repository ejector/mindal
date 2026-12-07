# Mindal shell integration for zsh, installed as .zshenv in the folder ZDOTDIR points to.
# Mindal starts zsh with ZDOTDIR set to this folder and the user's own ZDOTDIR in
# MINDAL_USER_ZDOTDIR (empty: HOME). Each startup file here loads the user's file of the same
# name with their ZDOTDIR in place; .zshrc then adds the integration and puts ZDOTDIR back.
__mindal_zdotdir=$ZDOTDIR
if [[ -f ${MINDAL_USER_ZDOTDIR:-$HOME}/.zshenv ]]; then
  if [[ -n ${MINDAL_USER_ZDOTDIR-} ]]; then ZDOTDIR=$MINDAL_USER_ZDOTDIR; else unset ZDOTDIR; fi
  . "${MINDAL_USER_ZDOTDIR:-$HOME}/.zshenv"
  # The user's .zshenv may set ZDOTDIR: their other startup files live there.
  if [[ -n ${ZDOTDIR-} ]]; then export MINDAL_USER_ZDOTDIR=$ZDOTDIR; fi
fi
if [[ -o interactive ]]; then
  ZDOTDIR=$__mindal_zdotdir
else
  # Only interactive shells read .zshrc, where the integration loads: put ZDOTDIR back now.
  if [[ -n ${MINDAL_USER_ZDOTDIR-} ]]; then export ZDOTDIR=$MINDAL_USER_ZDOTDIR; else unset ZDOTDIR; fi
  unset MINDAL_USER_ZDOTDIR
fi
unset __mindal_zdotdir
