# Runbook: gate-sandbox

*Status: built, used by nothing. Nothing in this repository starts it, and merging it changes no host.*

`bin/gate-sandbox` is a wrapper that runs one acceptance command in a restricted file and process view. It takes a check slot, as `bin/gate-slot` does, and runs the command inside [bubblewrap](https://github.com/containers/bubblewrap).

**It is incomplete.** The network is the caller's own: the command reaches everything the caller reaches, including services on the loopback address and Linux abstract sockets, which are not files. Until a later change closes the network, use it only to learn whether the checks still work inside the view. Do not count it as protection.

## Contract

A caller needs only this section.

**Call.** `gate-sandbox <command> [args...]`, with the worktree as the current folder. The worktree must be a linked git worktree (its `.git` is a file) and a direct child of a folder on a `worktrees` line.

**Folders in, read-only.** The `ro` paths, and the worktree's `.git` file as a copy.

**Folders in and out, writable.** The worktree at its real path, the `rw` paths, and for the install command only the `install-rw` paths.

**Private, removed afterwards.** An empty home folder at the user's normal home path, and `/tmp`. Both are on disk, below the `scratch` folder. `TMPDIR` is always `/tmp`.

**Absent.** Everything else: the rest of the home folder, other worktrees, `/run`, `/var`, `/snap`, `/sys`, the devices of the host (a minimal `/dev` replaces them) and the processes of the host. A program reports these as missing, not as forbidden.

**Environment.** Empty, then the `env` and `set` lines, then `PATH`, `HOME`, `TMPDIR`, `USER`, `LOGNAME`, `SHELL` and `FLEET_V2_GATE_SLOT`. Open files of the caller are closed, except the standard streams.

**Network.** Yes, unrestricted, in this version.

**Memory and number of processes.** Not limited by the wrapper. The caller's limits apply.

**Exit codes.**

| Code | Meaning |
|---|---|
| the command's own | The command ran and ended. 128 plus the signal when a signal ended it |
| 75, and the last line on stderr is `gate-slot: no slot within the wait limit` | No result: no slot was free, or the view could not be made, or it ended without reporting a result. In the last two cases the line before it starts with `gate-sandbox:` and gives the reason |
| 2 | Called without a command, or a usage or setup error of the slot program |

Treat the 75 case as "unknown, try again a limited number of times". A wrong configuration also gives it, and repeating does not help then: read the reason. A 75 without that last line is the command's own code.

**Start and end.** Before every command the same view is started once as a trial. The trial also checks that a command given by name exists on the configured path. The wrapper stays the parent and holds the slot until the command has ended. When the wrapper ends, for any reason, every process in the view ends.

## Configuration

One file, `/etc/fleet-v2/gate-sandbox.conf`. No variable or argument selects another one, and nothing in a worktree is consulted. The file, the slot program it names and every folder above both must belong to root and be writable by root only. Otherwise the wrapper refuses.

One entry per line, a word and its value. Lines that start with `#` are comments. An unknown word is refused.

| Line | Meaning |
|---|---|
| `slot <file>` | The slot program: an installed copy of `bin/gate-slot`. Needed |
| `path <folder>:<folder>` | `PATH` inside the view. Needed |
| `worktrees <folder>` | A folder whose direct children are worktrees. Needed, may repeat |
| `scratch <folder>` | An existing folder on disk, writable by the user, for the private folders. Needed |
| `ro <path>` | A file or folder to show read-only. A link is shown as the same link; list its target too |
| `rw <path>` | A file or folder to show writable |
| `install <command>` | The exact install command |
| `install-rw <path>` | A path that is writable for exactly that command and absent for all others |
| `env <name>` | Pass this variable on when the caller has it |
| `set <name> <value>` | Set this variable |

Later lines are laid over earlier ones. Refused: a path that does not exist or is reached through a link, anything that holds the home folder or overlaps the worktrees or the scratch folder, `/tmp`, and anything in `/dev`, `/sys`, `/proc`, `/run`, `/var` or `/snap`. The one exception is a single plain file in the last three, for a name resolver file.

An example with made-up paths:

```text
slot /usr/local/libexec/fleet-v2/gate-slot
path /opt/node/bin:/usr/bin:/bin
worktrees /srv/work/trees
scratch /srv/work/scratch
ro /usr
ro /bin
ro /sbin
ro /lib
ro /lib64
ro /etc/passwd
ro /etc/group
ro /etc/nsswitch.conf
ro /etc/hosts
ro /etc/resolv.conf
ro /run/systemd/resolve/stub-resolv.conf
ro /etc/ssl
ro /etc/ld.so.cache
ro /etc/alternatives
ro /etc/localtime
ro /opt/node
ro /srv/work/clone/.git
rw /srv/work/clone/.turbo/cache
install yarn install --immutable
install-rw /srv/work/yarn-cache
env LANG
set YARN_NM_MODE classic
```

Notes for choosing the paths:

- List single files of `/etc`, not the whole folder.
- Leave out `/etc/ssh`. Files of root show as owned by nobody inside the view, and the ssh client refuses such a system file.
- A writable shared cache is shared: one command can change what a later one reads from it.
- Package manager tools kept in the home folder can be listed one by one; the rest of the home folder stays absent.

## Limits to know

- The checks judge themselves. A command can still print or return whatever it likes about its own worktree.
- A caller that starts the check from another folder than the worktree is refused.
- Commands that write to the clone's `.git`, use the user's service manager or a container service do not work inside the view.
- A wrapper ended by `KILL` leaves its private folder in the scratch folder. A later call removes it once it is over five minutes old and no longer in use.
- The waiting metrics of the slot program name `gate-sandbox` as the command.

## Tests

`sh tests/gate-sandbox.test.sh`. The logic runs against a recording stand-in on any Linux host. The tests of the real view print a line that starts with `SKIP` where bubblewrap is missing or cannot start; that run proves nothing about the view. `scripts/gate-sandbox-hash.txt` pins the file.
