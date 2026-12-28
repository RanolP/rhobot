/**
 * Processes a code task's shell commands left running (a command started with & and never stopped): nobody else stops them,
 * since every command has its own sandbox. A task's processes are known by two marks, because neither shows all of them:
 * - RUN_ENV in the environment. ps does not show the environment of the system's own programs (yes, sleep, zsh).
 * - The process group of a shell the task started. A child keeps its group after the shell ends, and each shell notes its
 *   pid and time in the file SHELLS_ENV names (taskZdotdir's .zshenv). A program that made its own group is missed here.
 * What those processes started belongs to the task too.
 */
export const RUN_ENV = "RHOBOT_CODE_RUN";
export const SHELLS_ENV = "RHOBOT_CODE_SHELLS";

/** For .zshenv: notes the shell's pid and the time. */
export const NOTE_SHELL = `if [[ -n $${SHELLS_ENV} ]]; then
  { zmodload zsh/datetime && print -r -- "$$ $EPOCHSECONDS" >>| "$${SHELLS_ENV}" } 2>/dev/null
fi
`;
