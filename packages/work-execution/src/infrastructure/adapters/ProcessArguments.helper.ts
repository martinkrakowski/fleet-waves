/**
 * What the arguments of a recorded process say, as a shell function for the scripts of the detached jobs.
 *
 * `names_argument PID TEXT` answers by its status:
 *  - 0: the process is there and TEXT is one of its arguments;
 *  - 1: no such process, one that has ended (a zombie), or another process that got the pid;
 *  - 2: the process is there but shows no arguments. While a process replaces its program (`exec`), the kernel
 *    shows it with an empty command line until the new arguments are in place.
 *
 * Status 2 proves neither life nor death: a caller signals nothing on it, and bounds how long it waits for an
 * answer. An ended process has an empty command line for good, so its state decides between 1 and 2.
 *
 * The one read is kept with a mark behind it, so that an empty command line is told from one of empty arguments.
 * No dollar-brace sequence: the scripts are template literals.
 */
export const NAMES_ARGUMENT_FUNCTION = String.raw`names_argument() {
  [ -r "/proc/$1/cmdline" ] || return 1
  shown=$(tr "\000" "\n" 2>/dev/null < "/proc/$1/cmdline"; printf x)
  if [ "$shown" != x ]; then printf "%s\n" "$shown" | grep -qxF -- "$2" 2>/dev/null && return 0; return 1; fi
  case $(sed -n '$s/.*) //p' "/proc/$1/stat" 2>/dev/null) in ''|[ZXx]*) return 1;; esac
  return 2
}
`;
