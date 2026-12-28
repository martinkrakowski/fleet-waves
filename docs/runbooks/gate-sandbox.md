# Runbook: gate-sandbox

*Status: built, used by nothing. Nothing in this repository starts it, and merging it changes no host.*

`bin/gate-sandbox` is a wrapper that runs one acceptance command in a restricted file, process and network view. It takes a check slot, as `bin/gate-slot` does, and runs the command inside [bubblewrap](https://github.com/containers/bubblewrap).

Every command runs without a network, except the one configured install command. See [Network](#network).

## Contract

A caller needs only this section.

**Call.** `gate-sandbox <command> [args...]`, with the worktree as the current folder. The worktree must be a linked git worktree (its `.git` is a file) and a direct child of a folder on a `worktrees` line.

**Folders in, read-only.** The `ro` paths.

**Folders in and out, writable.** The worktree at its real path, the `rw` paths, and for the install command only the `install-rw` paths.

The worktree's `.git` file is writable like the rest of the worktree, but it is compared before and after the command. When it changed, the caller gets the 75 line instead of a result, and the reason names it. The wrapper does not repair the file: look at it before git is used in that worktree again.

**Private, removed afterwards.** An empty home folder at the user's normal home path, and `/tmp`. Both are on disk, below the `scratch` folder. `TMPDIR` is always `/tmp`.

**Absent.** Everything else: the rest of the home folder, other worktrees, `/run`, `/var`, `/snap`, `/sys`, the devices of the host (a minimal `/dev` replaces them) and the processes of the host. A program reports these as missing, not as forbidden.

**Environment.** Empty, then the `env` and `set` lines, then `PATH`, `HOME`, `TMPDIR`, `USER`, `LOGNAME`, `SHELL` and `FLEET_V2_GATE_SLOT`. Open files of the caller are closed, except the standard streams.

**Network.** None but an own, empty loopback. The install command keeps the caller's network. No variable, argument or other configuration line changes this.

**Memory and number of processes.** Not limited by the wrapper. The caller's limits apply.

**Exit codes.**

| Code | Meaning |
|---|---|
| the command's own | The command ran and ended. 128 plus the signal when a signal ended it |
| 75, and the last line on stderr is `gate-slot: no slot within the wait limit` | No result: no slot was free, or the command never started, or the view ended without reporting a result, or the worktree's `.git` file changed. Except for a busy host, the line before it starts with `gate-sandbox:` and gives the reason |
| 2 | Called without a command |

Treat the 75 case as "unknown, try again a limited number of times". A wrong configuration also gives it, and repeating does not help then: read the reason. A 75 without that last line is the command's own code.

Three codes can come from outside the command, without the line above:

- 143, 130 or 129: the wrapper was ended by TERM, INT or HUP while it waited for a slot or while the command ran. A signal between the two, before the command started, gives the 75 line.
- 2: the slot program found a setup error that the wrapper did not find first. The wrapper checks its settings, `flock` and the lock folder before it calls it.
- 126 or 127: the installed wrapper was removed or changed while it waited for a slot.

**Start and end.** Before every command the same view is started once as a trial. The trial also checks that a command given by name exists on the configured path. The wrapper stays the parent and holds the slot until the command has ended. When the wrapper ends, every process in the view ends. One gap remains: a wrapper ended by `KILL` in the instant between starting bubblewrap and bubblewrap asking to end with it leaves the command running, without a slot, until it is done.

## Configuration

One file, `/etc/fleet-v2/gate-sandbox.conf`. No variable or argument selects another one, and nothing in a worktree is consulted. The file, the slot program it names and every folder above both must belong to root (a copy of the slot program in a home folder is refused) and be writable by root only. Otherwise the wrapper refuses.

One entry per line, a word and its value. Lines that start with `#` are comments. An unknown word is refused.

| Line | Meaning |
|---|---|
| `slot <file>` | The slot program: an installed copy of `bin/gate-slot`. Needed |
| `path <folder>:<folder>` | `PATH` inside the view. Needed |
| `worktrees <folder>` | A folder whose direct children are worktrees. Needed, may repeat |
| `scratch <folder>` | An existing folder on disk, writable by the user, for the private folders. Needed |
| `ro <path>` | A file or folder to show read-only. A link is shown as the same link; list its target too. Its target is read once, so a later change of the link changes nothing in the view |
| `rw <path>` | A file or folder to show writable |
| `install <command>` | The exact install command, the only one that keeps the network. Without this line no command has it |
| `install-rw <path>` | A path that is writable for exactly that command and absent for all others |
| `env <name>` | Pass this variable on when the caller has it |
| `set <name> <value>` | Set this variable |

Every listed path and the worktree are opened once, checked as opened, and shown from that open object. A path that is swapped after its check changes nothing in the view. This needs a bubblewrap with `--bind-fd` and `--ro-bind-fd`: version 0.10 or later, or a 0.9.0 package that carries them. Check with `bwrap --help`. Without them every command gives the 75 line.

Refused: a path that does not exist or is reached through a link, anything that holds the home folder or overlaps the worktrees or the scratch folder, a path below a folder that is listed before it, the folder `/tmp` itself, and anything in `/dev`, `/sys`, `/proc`, `/run`, `/var` or `/snap`. The one exception is a single plain file in the last three, for a name resolver file.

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
- List no folder in which a service of the host keeps a socket. A socket that is a file is reached through the file view, also without a network and also when the folder is read-only.
- Leave out `/etc/ssh`. Files of root show as owned by nobody inside the view, and the ssh client refuses such a system file.
- A writable shared cache is shared: one command can change what a later one reads from it.
- Package manager tools kept in the home folder can be listed one by one; the rest of the home folder stays absent.

## Network

**Closed for every command but the install:** the services of the host on its loopback address, its Linux abstract sockets (these are not files and belong to the network), the local network, the internet and name lookup.

**Still works:** a server that the command starts itself, on `127.0.0.1` or on an abstract socket, for as long as the command runs. Two checks at the same time can use the same port, because each has its own loopback. Names in a listed `/etc/hosts`, such as `localhost`, work too.

**The install command** is recognised only when every word equals the `install` line: no word more or less, no path before the name, not inside a shell or another program. Anything else runs without the network and without the `install-rw` paths.

An install is more than a download, so do not read it as a closed step. Code can run during it, with the caller's network, and can reach what the caller reaches there. In this repository:

- `.yarnrc.yml` sets `enableScripts: false`, so install scripts of dependencies do not run. `dependenciesMeta` in `package.json` allows one exception, `esbuild`.
- That setting does not cover `preinstall`, `install` and `postinstall` scripts of the workspaces themselves. There are none today.
- Both files, and a Yarn plugin or `yarnPath` named in `.yarnrc.yml`, belong to the worktree. A change under test can change them. Review such a change before its install runs.

The file and process view is the same during an install. Keep credentials out of the listed paths and out of the `env` and `set` lines.

**A check that needs the network** fails with its own exit code, not with 75, because the view worked. Typical messages are `ENETUNREACH`, `Network is unreachable`, `EAI_AGAIN`, `Temporary failure in name resolution`, and `ECONNREFUSED` for a service on the host's loopback address. A package manager that wants to download itself or a missing package fails in the same way. To confirm it, run the same command in the same worktree once without the wrapper; if you do not trust the worktree, read the message only. Then repair the check: fetch in the install step, or let the check start its own server.

**A host that cannot make an empty network** gives 75 for every command but the install, with `the trial start failed` and the message of bubblewrap before it. Repair the host. The wrapper never uses the open network instead.

**The way back.** There is no switch for the network. Point the caller's slot program setting back at `bin/gate-slot`: checks then run without any view, as they do without this wrapper. Installing an earlier version of the wrapper would open the network for every command again.

## When every check on a host gives 75

A listed path that was moved, deleted or replaced by a link is refused, and it is part of every view. So one such path stops every check on the host, not only those of one worktree.

1. Read the line before the last one on stderr. It names the path: `is a link and cannot be writable`, `is reached through a link or was moved`, `does not exist` or `cannot be opened`.
2. Look at the path with `ls -ld` and find out who replaced it before you repair it. Treat a link that nobody made on purpose as an incident.
3. Restore the real folder, or change the configuration when the move was intended. The next check then works; nothing has to be restarted.

A read-only path that became a link is shown as that link, without its target, so the view may start and the tools then report missing files.

## Limits to know

- The checks judge themselves. A command can still print or return whatever it likes about its own worktree.
- A caller that starts the check from another folder than the worktree is refused.
- Commands that write to the clone's `.git`, use the user's service manager or a container service do not work inside the view.
- A wrapper ended by `KILL` leaves its private folder in the scratch folder. A later call removes it once it is over five minutes old and no longer in use.
- The waiting metrics of the slot program name `gate-sandbox` as the command.

## Tests

`sh tests/gate-sandbox.test.sh`. The logic runs against a recording stand-in on any Linux host. The tests of the real view print a line that starts with `SKIP` where bubblewrap is missing or cannot start; that run proves nothing about the view. GitHub CI skips them. **Run the test by hand on a host with bubblewrap before each installation of the wrapper**, and install only when its last line is `gate-sandbox: all tests passed`. `scripts/gate-sandbox-hash.txt` pins the file.
