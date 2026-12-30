# Runbook: starting lanes through a pull runner

*Date: 2026-12-22 · Status: operator runbook for this checkout. Off by default. No live run has been made yet.*

This is not the cutover of the merge train; that one is in `cutover.md`.

## What changes and what stays on ssh

Only the start of a lane moves. The conductor hands the start to the API as a job, and the agent on the lane host
(`fleet-hostd --pull`) takes it and starts the session there. Everything else stays as it is: stop, inspect, abort and list of
sessions, worktrees, gates, artifacts, agy lanes and reviews. The ssh access of the conductor is still needed.

## The switch

`dispatchMode` on the host's entry in the runner registry (the JSON file `FLEET_SHADOW_PULL_RUNNERS` names):

| Value | A lane start |
|---|---|
| `ssh`, or no field | goes over ssh, and the runner sees nothing |
| `shadow` | goes over ssh; afterwards a copy of the job is sent to the runner, which checks it and starts nothing |
| `pull` | goes to the runner |

The value is read at every start, so a change needs no restart, if the host had an entry when the driver started. A registry that
cannot be read counts as `ssh`, and so does an entry with an unknown field or value, because such a file is refused as a whole.
Change it on a copy and move the copy into place:

```sh
registry='<absolute path of the registry>'
cp "$registry" "$registry.new" && "$EDITOR" "$registry.new"
python3 -m json.tool "$registry.new" >/dev/null && chmod 600 "$registry.new" && mv "$registry.new" "$registry"
```

## Settings

| Process | Setting | Meaning |
|---|---|---|
| Conductor | `FLEET_SHADOW_PULL_RUNNERS` | absolute path of the runner registry; unset keeps every start on ssh |
| Conductor | `FLEET_API_URL` | base URL of the API |
| Conductor | `FLEET_SHADOW_PULL_OPERATE_TOKEN_FILE`, `FLEET_SHADOW_PULL_READ_TOKEN_FILE` | absolute 0600 files, no link in the path |
| API | `FLEET_STATE_DIR` | must be the conductor's: a submitted job is compared with the attempt recorded there |
| API | `FLEET_RUNNER_DIGEST_FILE` | digests of the runners' credentials |
| API | `FLEET_RUNNER_CLIENT_DIGEST_FILE` | digests of the conductor's two tokens, scopes `operate` and `read`; submit and cancel accept only an `operate` token listed here |
| API, Conductor | `FLEET_RUNNER_DURABLE_OUTCOMES=1` | durable runner memory under the state directory, so the conductor can settle the late result of a start; the API and conductor need this switch together |
| API | `runner-registry` in its state directory, 0600 | one `<repository> <runnerId> <hostScope>` per line, one space between fields |
| Agent | `FLEET_PULL_SHADOW=1` | answers shadow jobs; starts nothing, also when the config has a `laneLauncher` |
| Agent | `laneLauncher` in its config file | lets the agent start lanes |
| Agent | `FLEET_HOSTD_RESULT_OUTBOX=1` | keeps each lane start's result in a private outbox and posts it until the server confirms it |

In `runner-registry`, `hostScope` must be the installation's name of the host, because the API picks the line by the host recorded
on the attempt. A repository served on two hosts has two lines. A repository known under two URLs needs a line for each.

`laneLauncher` has these fields and no others: `runnerScript` and `authFile` (absolute paths outside every worktree root; `authFile`
is optional), `runnerScriptSha256`, `remotePort` (the session server's port on that host) and `allowedModels` (exact names). A new
version of the script needs a new hash here, or every start is refused with `lane-runner-script-unverified`.

The repositories a pull start accepts are the keys of `gateCommands` in that same config. A `laneLauncher` with no `gateCommands`
accepts none, and every start is refused `not-registered`. The `repositories` list printed by `fleet-v2 hostd render-config` is not
that set.

Run the agent as a service that ends only its main process when it stops (for systemd, `KillMode=process`). Otherwise a restart of
the agent also ends the clients of lanes it started.

## The agent's record of started jobs

Before the agent starts a lane it writes one small file for the job into `lane-starts/` in its state directory. A job with such a
file is never started again: a repeated offer is answered `unknown` with `lane-start-already-recorded`, also after a restart of the
agent and after the worktree is gone. An older agent kept these files in `fleet-lane-starts/` in the clone's git directory; that
place is still read, and nothing is written there. Leave the folder in place while the agent reads it.

The state directory and `lane-starts/` must belong to the agent's user; the first must not be writable for others, and the second is
closed to them. The agent makes `lane-starts/` and the file `lane-starts.id` beside it at the first start. A record goes when it is
older than 30 days and 10,000 newer ones exist. Above 50,000 records nothing is started.

Run one agent service per host with one fixed `--state-dir`. To move the state directory, stop the agent and take `lane-starts/` and
`lane-starts.id` along together. A start is refused with `lane-start-not-recorded` when a record cannot be read or written, or when
`lane-starts/` was emptied, replaced or moved alone. Put the folder back if you can. If it is lost, stop the agent, set
`dispatchMode` to `ssh`, wait until no start is on its way and reconcile has settled every `unknown` one, and then remove
`lane-starts/` and `lane-starts.id` together; the next start makes both again. Nothing on the host can tell a state directory that
lost both from a new one, so treat a lost state directory the same way.

## Durable results

`FLEET_RUNNER_DURABLE_OUTCOMES` and `FLEET_HOSTD_RESULT_OUTBOX` are both off by default and on only for exactly `1`. The API and
the conductor need `FLEET_RUNNER_DURABLE_OUTCOMES` together, with the same state directory: the API keeps the last grant of each
job, its cancels, the results of jobs and the late results of starts in a private file under the state directory
(`runner-state/memory.json`) for 24 hours, with no token kept, and the conductor reads the late result of a start to settle a
dispatch whose answer never came back. Each process reads the switch once, when it starts: every change needs a restart of both.
With the switch only on the API, nothing reads the late results. With it only on the conductor, the conductor still asks, and the
API answers from what it has seen since its own start, so a result is lost with a restart of the API.

The state directory must exist, belong to the user of the API and not be writable for others; otherwise the API refuses to start.
One API process uses it at a time: a second one is refused after a second. A memory file that is damaged or gone is a loss. The
API then starts, says so once on stderr and, for 24 hours, queues only jobs of attempts created after the loss. A start of an
older attempt is refused with 429, which the conductor reads as "nothing was started". The ages are
compared by the clock: the API and the conductor must run on one host with a synchronised clock, and nobody sets it back by hand. The empty or damaged file
`memory.json.unreadable-<time>` is the sign of the loss: leave it in place. Never delete `memory.json` to get past a problem.

With `FLEET_HOSTD_RESULT_OUTBOX=1`, the agent keeps the result of every lane start in a private outbox directory under its state
directory (`outbox/`), with no token, path or brief kept, and posts it to `POST /runner/v1/results` in the background until the
server confirms it. Entries older than 24 hours are dropped, and above 256 stored or 64 set-aside entries the oldest go. Starts
are never held back by an undelivered result; an older build of the API, conductor or agent ignores these files.

`start-result-conflict` reports a result the server refused as contradicting what it knows (409): the entry is set aside on disk,
never silently deleted. Look at the server's own record before doing anything by hand. The service must allow the agent 90 seconds
to stop (for systemd, for example `TimeoutStopSec=90`), so the agent's last delivery pass can finish sending the results it kept.

## Before `shadow`

1. The API answers on the runner's route: `POST <api>/runner/v1/leases` without a credential is 401. A 404 means that
   `FLEET_RUNNER_DIGEST_FILE` is not set.
2. `fleet-v2 runners list` shows the runner with a recent pull, and `fleet-v2 runners doctor` exits 0 (its credential line stays
   unknown, because the command does not contact the host). Both read the registry file `FLEET_RUNNER_REGISTRY_PATH` names; set it
   to the same file.
3. The agent has `FLEET_PULL_SHADOW=1` and no `laneLauncher`.

## Reading the shadow

```sh
FLEET_RUNNER_REGISTRY_PATH="$registry" fleet-v2 --state-dir '<state dir>' runners shadow
```

It prints one line per registered runner. `healthy` counts the passes in a row, newest first, in which every shadow job was checked
by the runner and answered; `ended-by` says what stopped the count; `skipped` counts the starts that were not offered, by reason.
A pass with a job that is still waiting for its answer is not counted, and it does not end the count. The job ends the count when
its time to answer is over.

- `enough`: 20 healthy passes, each with at least one job. The command exits 0 only when every registered runner has this.
- `not-enough`: wait, or look at `ended-by`.
- `alarm`: a shadow job says that it started something. Set the host to `ssh` and stop the agent before looking further.

## Before `pull`

1. `runners shadow` says `enough` for the runner.
2. The agent's user can read the session server's credential file and write to the worktrees.
3. `laneLauncher` is in the agent's config, `FLEET_PULL_SHADOW` is no longer set, and the agent was restarted. The shadow stays
   healthy: an agent with a launcher still starts nothing for a shadow job. While `FLEET_PULL_SHADOW=1` is set, a `pull` start is
   answered `runner-unavailable` with the reason `shadow-mode-not-launched`.

Then set the host's entry to `pull` and let one lane start.

## Reading a pull start

Each start has a record in `<state dir>/pull-starts/`, named after the job, `<attempt id>.p<dispatch number>`. The `.json` file is
written before the job is submitted, the `.outcome.json` file when the wait is over.

| Outcome | Meaning | What to do |
|---|---|---|
| `started` | the session runs; its id is in the record | nothing |
| `refused` | the host refused this start and started nothing | read the reason, correct the setting |
| `blocked` | a session already runs in the worktree | the attempt keeps its reservation; reconcile or a stop settles it |
| `runner-unavailable` | nothing was started, because of the runner, the API or the provider | read the reason |
| `unknown` | the start may have happened | nothing by hand at first: the attempt keeps its reservation until reconcile has looked at the worktree |

A start goes over ssh instead only before its record is written, when something the runner needs is missing. The reasons are:

- the conductor's settings are incomplete or a token file cannot be used (`pull-client-unavailable`), or the registry cannot be read
  (`pull-registry-unreadable`);
- the runner is not enrolled or not healthy (`pull-runner-not-enrolled`, `pull-doctor-not-ok`, `pull-liveness-stale`, `pull-unavailable`);
- the start itself does not fit: no dispatch number, no model, a brief outside the worktree, an unknown repository, or a time limit over
  24 hours (`pull-no-dispatch-revision`, `pull-no-model`, `pull-brief-outside-worktree`, `pull-no-repository`, `pull-time-limit-too-long`);
- the run records or the start record failed (`pull-not-ready`, `pull-intent-not-recorded`).

After the record is written, the same
start is never tried over ssh. The driver prints each new reason once, on stderr, as `{"shadowPull":"<code>"}`.

The conductor waits 60 seconds for a start and then sends one cancel. A cancel ends a job that has not started. It never stops a lane
that runs: use the usual stop for that.

If an attempt stays `unknown` after reconcile, follow `reconcile-an-attempt.md`. This can happen when the host lost power
between its own record of the start and the start itself.

## Going back

1. Set `dispatchMode` to `ssh`. The next start goes over ssh, without a restart.
2. Leave a start that is on its way alone. It ends by itself in about a minute, and reconcile settles an `unknown` one.
3. To take the agent out completely, remove `laneLauncher` and restart it, or stop it. Running lanes are not affected.
4. To turn durable results off, remove `FLEET_RUNNER_DURABLE_OUTCOMES` from the environment of the conductor and restart it, then
   do the same for the API. `dispatchMode` does not do this: until its restart, a conductor goes on settling earlier pull starts
   from late results, also with `ssh`. Do this first when a late result has settled an attempt wrongly. Attempts that are already
   settled stay as they are. Leave `runner-state/` and `pull-starts/` in place: without the switch nothing reads `runner-state/`,
   and `pull-starts/` still keeps a start from happening twice.
5. Before an older conductor build is installed, remove every `dispatchMode` field. An older build refuses a registry with a field
   it does not know.

Stop using `pull` at once when a worktree ever has two sessions, or when an `unknown` start is not settled by reconcile.

## Never

- Never delete a file in `pull-starts/`, in the agent's `lane-starts/`, or in `fleet-lane-starts/` in the clone's git directory, to
  repeat a start. They are what keeps one start from happening twice.
- Never run two agents with different state directories for one host, and never go back to an older agent while a start is on its way.
- Never start a lane by hand for an attempt whose start is `unknown`.
- Never put a token on a command line, in a repository file or in the registry.
