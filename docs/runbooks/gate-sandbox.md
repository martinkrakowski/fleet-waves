# Runbook: gate-sandbox

*Status: a host uses it when `runner.gateSlot.path` in its installation file names an installed copy. Merging a change here changes no installed copy: an administrator replaces that by hand, see [Replacing the installed copy](#replacing-the-installed-copy).*

`bin/gate-sandbox` is a wrapper that runs one acceptance command in a restricted file, process and network view. It takes a check slot, as `bin/gate-slot` does, and runs the command inside [bubblewrap](https://github.com/containers/bubblewrap).

Every command runs without a network, also the package install. See [Network](#network). Every command runs under a limit on memory and on the number of processes. See [Memory and number of processes](#memory-and-number-of-processes).

## Contract

A caller needs only this section. The caller and its standard input, output and error streams are trusted: the command gets these three streams as they are, whatever they lead to.

**Call.** `gate-sandbox <command> [args...]`, with the worktree as the current folder. The worktree must be a direct child of a folder on a `worktrees` line, and either a linked git worktree (its `.git` is a file) or a [worktree with its own repository](#a-worktree-with-its-own-repository).

**Folders in, read-only.** The `ro` paths.

**Folders in and out, writable.** The worktree at its real path and the `rw` paths. The install command gets nothing more.

The worktree's `.git` file is writable like the rest of the worktree, but it is compared before and after the command. When it changed, the caller gets the 75 line instead of a result, and the reason names it. The wrapper does not repair the file: look at it before git is used in that worktree again.

**Private, removed afterwards.** An empty home folder at the user's normal home path, and `/tmp`. Both are on disk, below the `scratch` folder. `TMPDIR` is always `/tmp`.

**Absent.** Everything else: the rest of the home folder, other worktrees, `/run`, `/var`, `/snap`, `/sys`, the devices of the host (a minimal `/dev` replaces them) and the processes of the host. A program reports these as missing, not as forbidden.

**Environment.** Empty, then the `env` and `set` lines, then `PATH`, `HOME`, `TMPDIR`, `USER`, `LOGNAME`, `SHELL` and `FLEET_V2_GATE_SLOT`. The install command also gets `YARN_ENABLE_NETWORK=0` and `YARN_ENABLE_TELEMETRY=0`; an `env` or `set` line for the first name is refused. Open files of the caller are closed, except the standard streams.

**Network.** None but an own, empty loopback. This holds for the install command too. No variable, argument or configuration line changes it.

**Memory and number of processes.** Limited for the wrapper and everything it starts together, from the moment before the trial start. A reached limit is one line on stderr that starts with `gate-sandbox: `; the exit code stays the command's own. The wrapper leaves the control group of its caller for this, so limits of the caller's group (memory, processes, running time) no longer reach the check, and stopping that group does not end it. Send TERM to the wrapper instead.

**Exit codes.**

| Code | Meaning |
|---|---|
| the command's own | The command ran and ended. 128 plus the signal when a signal ended it |
| 75, and the last line on stderr is `gate-slot: no slot within the wait limit` | No result: no slot was free, or the limits could not be set, or the command never started, or the view ended without reporting a result, or the worktree's `.git` file changed. Except for a busy host, the line before it starts with `gate-sandbox:` and gives the reason |
| 75, and the last line on stderr is `gate-sandbox: no result, look at the .git folder before the next check` | No result: the `.git` folder of a [worktree with its own repository](#a-worktree-with-its-own-repository) changed during the check, or could not be compared after a stop. The line before it says when, and why if there is a more exact reason. Do not repeat the check before somebody has looked |
| 2 | Called without a command |

Treat the first 75 case as "unknown, try again a limited number of times". A wrong configuration also gives it, and repeating does not help then: read the reason. A 75 without one of these two last lines is the command's own code.

A release of the platform that does not know the second last line neither repeats that check nor takes it as passed, and shows it as a failed command with `exit 75` and these two lines at the end of its output.

Three codes can come from outside the command, without the line above:

- 143, 130 or 129: the wrapper was ended by TERM, INT or HUP while it waited for a slot or while the command ran. A signal between the two, before the command started, gives the 75 line. For a worktree with its own repository, the `.git` folder is compared before the wrapper ends, whenever the signal came: a change gives 75 with the line of the change. Without a change the codes are the ones above, and a signal after the command ended, during the last comparison, gives the slot line with the reason `stopped after the command ended`. After a signal each of the two readings of the comparison ends after five seconds at most; a folder that was not read by then is not taken as unchanged and gives the line of the change too.
- 2: the slot program found a setup error that the wrapper did not find first. The wrapper checks its settings, `flock` and the lock folder before it calls it.
- 126 or 127: the installed wrapper was removed or changed while it waited for a slot.

**Start and end.** Before every command the same view is started once as a trial. The trial also checks that a command given by name exists on the configured path. The wrapper stays the parent and holds the slot until the command has ended. When the wrapper ends, every process in the view ends. One gap remains: a wrapper ended by `KILL` in the instant between starting bubblewrap and bubblewrap asking to end with it leaves the command running, without a slot, until it is done.

## A worktree with its own repository

Its `.git` is a folder. The wrapper accepts it only when all of this holds, and otherwise gives the 75 line with the reason:

- The configuration has the line `objects`, which names the clone's `objects` folder. The worktree is never asked where the clone is.
- `.git` is a real folder. It and everything in it are plain files and folders of the user who runs the check, at most 100000 of them and 1 GiB together.
- It has `HEAD`, `config`, `objects` and `refs`, and no `commondir`, `gitdir`, `modules`, `worktrees`, `config.worktree` or `core.worktree` setting. So it is not part of another repository and serves no other folder.
- No file in it has a second name (a hard link), except files below `objects`. Neither the platform nor git gives other files one. `git clone` of the worktree on the same disk does it for the object files, so these are accepted; `objects/info/alternates` is not one of them.
- Its `config` has none of these settings: `include`, `includeIf`, `extensions.worktreeConfig`, `core.hooksPath`, `core.fsmonitor`, `core.sshCommand`, `core.pager`, `core.editor`, `core.attributesFile`, `core.askPass`, `pager.*`, `credential.helper` (also for one address), `gpg.program` (also `gpg.<format>.program`), `filter.*`, `diff.external`, `diff.<driver>.command`, `diff.<driver>.textconv`, `merge.<driver>.driver`, or an alias that starts a program (its value begins with `!`). They lead to files or programs that the comparison below does not cover. The settings that the platform writes for a new worktree are accepted, and so is every other setting.
- Its `config` can be read line by line: at most 64 KiB, only headers, settings and comments in the usual form, no value that goes on in the next line (it ends in an odd number of backslashes), no carriage return or other control character. The wrapper reads the file itself and does not ask git. The reason gives the number of the first line it cannot read.
- `objects/info/alternates` has exactly one line, and that is the path of the `objects` line, letter for letter.

**What the command sees.** The clone's `objects` folder, read-only. `ro` and `rw` lines that name the clone's `.git` folder or something in it are left out for such a worktree. A listed folder above it is refused, because it would show the whole clone. The worktree is writable, but its `.git` folder is read-only, as the git data of a linked worktree is: git can read, and a command that stages, commits or changes a setting fails with its own code.

**What is compared.** Everything in the worktree's `.git` folder: names, kinds, modes, owners and contents, before the trial start, after it and after the command. Times are left out, because reading and refreshing change them. The result of a reading is kept in memory, so a full scratch folder is never taken for a change. The comparison is needed next to the read-only view, because an object file can have a second name elsewhere in the worktree, and because a process outside the view can still write there. No list of important files has to be kept up to date, since nothing is left out. The clone's objects are not compared, as for a linked worktree: the command sees them read-only and the worktree holds no second name of them.

A difference gives 75 with the last line `gate-sandbox: no result, look at the .git folder before the next check`. It is not the line of a busy host, because a caller repeats a check after that one, and the repeated check would start from the changed folder. The wrapper repairs nothing: look at the folder before git is used in it again.

## Configuration

One file, `/etc/fleet-v2/gate-sandbox.conf`. No variable or argument selects another one, and nothing in a worktree is consulted. The file, the slot program it names and every folder above both must belong to root (a copy of the slot program in a home folder is refused) and be writable by root only. Otherwise the wrapper refuses.

One entry per line, a word and its value. Lines that start with `#` are comments. An unknown word is refused.

| Line | Meaning |
|---|---|
| `slot <file>` | The slot program: an installed copy of `bin/gate-slot`. Needed |
| `path <folder>:<folder>` | `PATH` inside the view. Needed |
| `worktrees <folder>` | A folder whose direct children are worktrees. Needed, may repeat |
| `scratch <folder>` | An existing folder on disk, writable by the user, for the private folders. Needed |
| `memory-mib <number>` | The most memory for one check, in MiB, from 256 to 65536. Needed |
| `processes <number>` | The most processes and threads for one check, from 64 to 16384. Needed |
| `ro <path>` | A file or folder to show read-only. A link is shown as the same link; list its target too. Its target is read once, so a later change of the link changes nothing in the view |
| `rw <path>` | A file or folder to show writable |
| `objects <folder>` | The `objects` folder of the clone. Needed for worktrees with their own repository only; it changes nothing for linked worktrees. At most one |
| `install <command>` | The exact install command. It runs without a network, from the packages in the cache |
| `env <name>` | Pass this variable on when the caller has it |
| `set <name> <value>` | Set this variable |

Every listed path and the worktree are opened once, checked as opened, and shown from that open object. A path that is swapped after its check changes nothing in the view. This needs a bubblewrap with `--bind-fd` and `--ro-bind-fd`: version 0.10 or later, or a 0.9.0 package that carries them. Check with `bwrap --help`. Without them every command gives the 75 line.

Refused: a path that does not exist or is reached through a link, anything that holds the home folder or overlaps the worktrees or the scratch folder, a path below a folder that is listed before it, the folder `/tmp` itself, and anything in `/dev`, `/sys`, `/proc`, `/run`, `/var` or `/snap`.

An example with made-up paths:

```text
slot /usr/local/libexec/fleet-v2/gate-slot
path /opt/node/bin:/usr/bin:/bin
worktrees /srv/work/trees
scratch /srv/work/scratch
memory-mib 8192
processes 4096
ro /usr
ro /bin
ro /sbin
ro /lib
ro /lib64
ro /etc/passwd
ro /etc/group
ro /etc/nsswitch.conf
ro /etc/hosts
ro /etc/ssl
ro /etc/ld.so.cache
ro /etc/alternatives
ro /etc/localtime
ro /opt/node
ro /srv/work/corepack
ro /srv/work/yarn-cache
ro /srv/work/clone/.git
objects /srv/work/clone/.git/objects
rw /srv/work/clone/.turbo/cache
install yarn install --immutable
env LANG
set YARN_NM_MODE classic
set YARN_GLOBAL_FOLDER /srv/work/yarn-cache
set COREPACK_HOME /srv/work/corepack
```

Notes for choosing the paths:

- List single files of `/etc`, not the whole folder.
- List no folder in which a service of the host keeps a socket. A socket that is a file is reached through the file view, also without a network and also when the folder is read-only.
- Leave out `/etc/ssh`. Files of root show as owned by nobody inside the view, and the ssh client refuses such a system file.
- A writable shared cache is shared: one command can change what a later one reads from it.
- List the package cache as `ro`. With a full cache the install writes nothing there. Yarn compares a package with its checksum in `yarn.lock` only when the entry has one. Entries for one platform only (those with a `conditions:` line) can lack it, so a changed file in the cache would not be noticed for them.
- The Yarn that corepack starts must be in the listed corepack folder already. It cannot be downloaded inside the view.
- Package manager tools kept in the home folder can be listed one by one; the rest of the home folder stays absent.

## Network

**Closed for every command, also the install:** the services of the host on its loopback address, its Linux abstract sockets (these are not files and belong to the network), the local network, the internet and name lookup.

**Still works:** a server that the command starts itself, on `127.0.0.1` or on an abstract socket, for as long as the command runs. Two checks at the same time can use the same port, because each has its own loopback. Names in a listed `/etc/hosts`, such as `localhost`, work too.

**The install command** is recognised only when every word equals the `install` line: no word more or less, no path before the name, not inside a shell or another program. Anything else runs without the two Yarn variables. It sees the same files.

The install takes every package from the cache on the host. Code can still run during it, in the same closed view and under the same limits. It cannot write to a cache that is listed as `ro`. In this repository:

- `.yarnrc.yml` sets `enableScripts: false`, so install scripts of dependencies do not run. `dependenciesMeta` in `package.json` allows one exception, `esbuild`. The mark `built: true` there is stronger than `enableScripts: false`: the scripts of a marked dependency do run during the install.
- That setting does not cover `preinstall`, `install` and `postinstall` scripts of the workspaces themselves. There are none today.
- Both files, and a Yarn plugin or `yarnPath` named in `.yarnrc.yml`, belong to the worktree. A change under test can change them, and nothing holds back its install until somebody has read the change. The view limits what that code reaches; it does not stop the code.

The file and process view is the same during an install. Keep credentials out of the listed paths and out of the `env` and `set` lines.

**A check that needs the network** fails with its own exit code, not with 75, because the view worked. Typical messages are `ENETUNREACH`, `Network is unreachable`, `EAI_AGAIN`, `Temporary failure in name resolution`, and `ECONNREFUSED` for a service on the host's loopback address. For the install, see the next section. To confirm it, run the same command in the same worktree once without the wrapper; if you do not trust the worktree, read the message only. Then repair the check: make what it fetches a dependency, or let the check start its own server.

**A host that cannot make an empty network** gives 75 for every command, with `the trial start failed` and the message of bubblewrap before it. The wrapper never uses the open network instead. The usual cause is that ordinary users may not make user namespaces. Check it with:

```sh
sysctl kernel.apparmor_restrict_unprivileged_userns user.max_user_namespaces
```

The first must be `0`; a host whose kernel does not know the name has no such restriction. With `1`, bubblewrap needs an AppArmor profile that allows it `userns`. The second must be greater than `0`. Changing either is a decision of the host's administrator.

**The way back.** There is no switch for the network. Point the caller's slot program setting back at `bin/gate-slot`: checks and installs then run without any view, as they do without this wrapper. Installing an earlier version of the wrapper would open the network again, for the install or for every command.

## Memory and number of processes

The wrapper asks the user's service manager for a scope of its own with the two limits, the same request that `systemd-run --user --scope` makes, and then reads the values back from the kernel. When the request is refused, or the kernel does not show exactly the configured values, the caller gets the 75 line and nothing was started. Swap is not used, so `memory-mib` is all a check can have. Files in `/dev/shm` count as memory. Files in `/tmp` and the worktree are on disk; their cache counts too, but the kernel takes it back first.

**A reached limit** shows one of these lines on stderr, after the command's own output:

```text
gate-sandbox: memory limit reached (8192 MiB), processes ended by the kernel: 1
gate-sandbox: process limit reached (4096), starts that failed: 12
```

- *Memory.* The kernel ended the largest process of the check with `KILL`. A test runner then often reports a lost worker, or a tool ends with 137. The failure says nothing about the code under test until you know why it needed the memory.
- *Processes.* A start of a process or thread failed. Typical messages are `Resource temporarily unavailable`, `EAGAIN` and `can't start new thread`.
- A command can recover and end with 0. The line is there then too, and the result counts.
- When the limit ended the view itself, the result is the 75 line, with one of these lines before the reason.

First run the check again alone. When it happens again, compare with the main branch. If only the change under test reaches the limit, treat that as its fault. If the main branch reaches it too, measure and raise the number.

**Choosing the numbers.** Measured once on a host with 112 hardware threads, each check alone:

| Command | Peak memory | Peak processes and threads |
|---|---|---|
| `yarn build`, all packages, nothing in the turbo cache | 3856 MiB | 1986 |
| `yarn lint`, all packages | 4530 MiB | 439 |
| `yarn turbo run test`, 2 packages at a time with 3 workers each | 5865 MiB | 1149 |
| `yarn turbo typecheck --force`, all packages, with their builds | 3546 MiB | 498 |
| The tests of `packages/work-execution`, 4 workers, a quarter of the suite, stopped after 150 s | 1908 MiB | 262 |
| `yarn test:bin` with 4 files at once | 796 MiB | 57 |

The number of processes grows with the hardware threads of the host: most of the build's are workers of one tool that starts one per thread. The example leaves about 40 percent above the largest memory value and twice the largest process value. The memory limit is a ceiling and reserves nothing: ten checks at 8192 MiB together can take 80 GiB, which is more than a host with other work may have free. Measure again when a check grows: `memory.peak` and `pids.peak` in the control group of a `systemd-run --user --scope` hold the highest values.

**When every check says that the limits cannot be set,** check as the user who runs the checks:

```sh
XDG_RUNTIME_DIR=/run/user/$(id -u) systemd-run --user --scope -p MemoryMax=1G -p MemorySwapMax=0 -p TasksMax=100 \
  sh -c 'cd /sys/fs/cgroup$(cut -d: -f3- /proc/self/cgroup) && cat memory.max memory.swap.max pids.max'
```

It must print `1073741824`, `0` and `100`. `Failed to connect to bus` means that the user has no running service manager: an administrator switches it on with `loginctl enable-linger <user>`. A missing file or `max` means that the memory or process controller is not passed on to the user. The host needs control groups version 2 and systemd 253 or later.

## When a package is missing from the cache

The install then ends with Yarn's own exit code, `1`, not with 75. The output names each missing package:

```text
➤ YN0080: │ example-package@npm:1.0.0: Request to 'https://registry.yarnpkg.com/example-package/-/example-package-1.0.0.tgz' has been blocked because of your configuration settings
```

This is normal for a change that adds or updates a dependency. Repeating the check does not help. An operator of the host fills the cache:

1. Read the change of `package.json`, the workspaces' `package.json` files and `yarn.lock`. Stop when you do not want one of the packages on the host, when a new `resolution:` in `yarn.lock` is not of the kind `@npm:` or `@workspace:` (Yarn may run code to fetch the others), when one names an archive address of its own (`::__archiveUrl=`; the package then comes from that address, not from the registry), or when `packageManager` changes.
2. Make a clean checkout of the main branch for this step, outside the `worktrees` folders. No folder above the checkout may hold a `.yarnrc.yml`: Yarn reads those too, and such a file can name a program to run. **Never run this step in the worktree of a lane:** its `.yarnrc.yml` can name a program that Yarn then runs with your rights and your network.
3. When the change is not on the main branch yet, copy only the `package.json` files and `yarn.lock` you have read into that checkout. Do not copy `.yarnrc.yml` or `.yarn`. A change of those needs its own review.
4. In that checkout, as the user who runs the checks and with the `YARN_GLOBAL_FOLDER` of the configuration, run:

   ```sh
   YARN_GLOBAL_FOLDER=/srv/work/yarn-cache yarn install --immutable --mode=skip-build
   ```

   It downloads the missing packages, compares them with `yarn.lock` and runs no build script. This is the only step that writes to the cache; the checks see it read-only.
5. Remove the checkout and start the check again.

When Yarn itself is missing, the output has `Corepack is about to download` and then `Error when performing the request to`, also with exit code 1. In the clean checkout of the main branch, run `COREPACK_HOME=/srv/work/corepack corepack install`. A change that asks for another Yarn version needs its own review first.

## When every check on a host gives 75

A listed path that was moved, deleted or replaced by a link is refused, and it is part of every view. So one such path stops every check on the host, not only those of one worktree.

1. Read the line before the last one on stderr. It names the path: `is a link and cannot be writable`, `is reached through a link or was moved`, `does not exist` or `cannot be opened`.
2. Look at the path with `ls -ld` and find out who replaced it before you repair it. Treat a link that nobody made on purpose as an incident.
3. Restore the real folder, or change the configuration when the move was intended. The next check then works; nothing has to be restarted.

A read-only path that became a link is shown as that link, without its target, so the view may start and the tools then report missing files.

## Replacing the installed copy

The callers start the wrapper in the same way before and after a change of it, so the installed copy and the release of the platform can be replaced in either order:

- An older copy with a newer release: linked worktrees work as before. A worktree with its own repository gets the 75 line, never a result.
- A newer copy with an older release: linked worktrees work as before, and no other form is started.

The configuration has an order, because a copy that does not know the word `objects` refuses every check:

1. Run the test of the new copy by hand, see [Tests](#tests), and compare the new copy with `scripts/gate-sandbox-hash.txt`. Nothing compares an installed copy by itself.
2. The administrator replaces the installed copy in one step: write it next to the old one, then rename it. A check that is waiting for its slot at that moment goes on with the new copy.
3. Add the line `objects`.
4. Only then let lanes start with their own repository.

To go back, end the lanes with their own repository, remove the line `objects`, and only then install the older copy.

### The commands

Run them on the host, in one shell, as the user who runs the checks. Replace the three values in `<...>`: a clean checkout of the main branch, a linked worktree directly below a `worktrees` folder, and the clone. Stop at the first step that does not show what it should.

```sh
NEW=<checkout>; TREE=<linked worktree>; CLONE=<clone>
BIN=/usr/local/libexec/fleet-v2/gate-sandbox; CONF=/etc/fleet-v2/gate-sandbox.conf
```

| Step | Command | It worked when |
|---|---|---|
| 1a | `(cd "$NEW" && sha256sum -c scripts/gate-sandbox-hash.txt)` | it prints `bin/gate-sandbox: OK` |
| 1b | `sh "$NEW/tests/gate-sandbox.test.sh" > ~/gate-sandbox-test.log; tail -n 1 ~/gate-sandbox-test.log` | it prints `gate-sandbox: all tests passed` |
| 2a | `if [ -e "$BIN.before" ]; then echo stop; elif [ -e "$CONF.before" ]; then echo stop; else sudo cp -p "$BIN" "$BIN.before" && sudo cp -p "$CONF" "$CONF.before"; fi` | it does not print `stop`, and `cmp "$BIN" "$BIN.before" && cmp "$CONF" "$CONF.before"` prints nothing |
| 2b | `sudo install -o root -g root -m 0755 "$NEW/bin/gate-sandbox" "$BIN.new"` | `cmp "$NEW/bin/gate-sandbox" "$BIN.new"` prints nothing |
| 2c | `sudo mv -fT "$BIN.new" "$BIN"` | `stat -c '%U %a' "$BIN"` prints `root 755`, and `sha256sum "$BIN"` the number in `scripts/gate-sandbox-hash.txt` |
| 2d | `(cd "$TREE" && "$BIN" true; echo "code $?")` | it prints `code 0` and nothing else |
| 3a | `sudo cp -p "$CONF" "$CONF.new" && sudo sh -c 'echo "objects $1/.git/objects" >> "$2"' x "$CLONE" "$CONF.new"` | `diff "$CONF" "$CONF.new"` shows this one new line only |
| 3b | `sudo mv -fT "$CONF.new" "$CONF"` | `stat -c '%U %a' "$CONF"` prints `root 644`, and step 2d still prints `code 0` |
| 3c | the commands below the table | they print the same commit id twice, then `code 0` |

When the configuration has a line `objects` already, leave out steps 3a and 3b, but not 3c.

Step 2a prints `stop` when a copy with the name `.before` exists already. It belongs to an earlier replacement, or to a first try of this one, and may be the only copy of the version to go back to. Do not overwrite it. Compare it with the installed file (`cmp`). When both `.before` files equal the installed files, go on with step 2b. When the installed file is the new one already (`cmp "$NEW/bin/gate-sandbox" "$BIN"` prints nothing), this is a first try that stopped after step 2c: keep both `.before` files, they are the way back, and go on with step 2d. Only when the installed file is neither of the two do the `.before` files belong to an earlier replacement: give each one that exists a name with its date, `sudo mv -nT "$BIN.before" "$BIN.before-$(date -r "$BIN.before" +%F)"`, the same with `$CONF`, and do step 2a again.

Step 3c proves the value of `objects` itself, which no linked worktree uses. It makes a small repository of its own in a new folder next to the linked worktree, reads a commit of the clone through it in the view, and removes the folder:

```sh
OWN=$(dirname "$TREE")/gate-sandbox-objects
mkdir "$OWN" && {
  git init -q --template= --object-format="$(git -C "$CLONE" rev-parse --show-object-format)" "$OWN"
  echo "$CLONE/.git/objects" > "$OWN/.git/objects/info/alternates"
  git -C "$CLONE" rev-parse HEAD
  (cd "$OWN" && "$BIN" git rev-parse --verify "$(git -C "$CLONE" rev-parse HEAD)^{commit}"; echo "code $?")
  rm -rf -- "$OWN"
}
```

`borrows from another folder` means that the line `objects` does not name the objects folder of this clone. `File exists` means that the folder is left from an earlier try: look at it and remove it. It is not a worktree of the clone, so remove it also when the step fails.

To go back, after the last lane with its own repository has ended:

| Step | Command | It worked when |
|---|---|---|
| 1 | `sudo cp -p "$CONF" "$CONF.new" && sudo sed -i '/^objects /d' "$CONF.new" && sudo mv -fT "$CONF.new" "$CONF"` | `grep -c '^objects ' "$CONF"` prints `0`, and step 2d above prints `code 0` |
| 2 | `sudo cp -p "$BIN.before" "$BIN.new" && sudo mv -fT "$BIN.new" "$BIN"` | `cmp "$BIN" "$BIN.before"` prints nothing, and step 2d above prints `code 0` |

When the older copy knows the word `objects` and the line was there before, step 1 of going back is not needed.

## Known gaps

- The checks judge themselves. A command can still print or return whatever it likes about its own worktree.
- A caller that starts the check from another folder than the worktree is refused.
- One line `objects` serves one clone. Worktrees of a second clone on the same host can only be linked ones.
- Commands that write to the clone's `.git`, use the user's service manager or a container service do not work inside the view.
- Two tests need the user's service manager and skip in the view, each with a line that starts with `SKIP`: the tests of the real view in `tests/gate-sandbox.test.sh`, and one test of the detached lane jobs in `packages/work-execution`. Run them outside the view when a change touches what they cover.
- A command cannot raise its own limits, because the host mounts the control groups with `nsdelegate`, as systemd does. The tests of the real view check this; the wrapper does not, so run them on every host before the installation.
- The two limit lines are only a hint for the reader. A command can print them itself, and it can hide them. A caller must never judge a failed check differently because of them.
- A wrapper ended by `KILL` leaves its private folder in the scratch folder. A later call removes it once it is over five minutes old and no longer in use.
- The waiting metrics of the slot program name `gate-sandbox` as the command.

## Tests

`sh tests/gate-sandbox.test.sh`. The logic runs against a recording stand-in on any Linux host. The tests of the real view print a line that starts with `SKIP` where bubblewrap is missing or cannot start, or where the service manager of the user cannot set the limits (a container, a system service, the view itself); that run proves nothing about the view. GitHub CI skips them. The real install also needs `node` and this repository's Yarn in the corepack folder; it uses a registry and a cache of its own, never the shared cache. **Run the test by hand on a host with bubblewrap before each installation of the wrapper**, and install only when its last line is `gate-sandbox: all tests passed`. `scripts/gate-sandbox-hash.txt` pins the file.
