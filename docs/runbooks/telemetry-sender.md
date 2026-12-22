# Runbook: send run telemetry outside the driver

*Date: 2026-12-22 · Status: switch-on steps for the operator host · Owner decision: pending*

A driver that runs `conductor run --live --once` marks its runs for export at the end of the pass and stops its exporter
in the same moment. The exporter has to read the state first, so its request is aborted before it leaves and the spans stay
`pending`. The `timeout` counter in `fleet-v2 telemetry status` counts those aborted requests; it does not say the
collector was slow.

The separate sender is a short process on a timer. It exports the runs journalled in the last two hours, skips spans that
are already final, and never touches the driver. `FLEET_TELEMETRY_SENDER=process` in the driver's environment leaves the
driver's own exporter out; without it nothing changes.

## The backlog

`fleet-v2 telemetry export --backlog 500` resends the oldest spans that are still `pending`, at most 500 of them. It reads
its work list from the disposition store, so it survives restarts; it skips final spans and never reopens a rejected one.
A pending span that no record yields any more can never be sent and is recorded as `expired`, which `telemetry status`
counts. A trace that sampling or the dry-run policy leaves out now stays `pending`. Nothing expires while the run or the
attempt store is empty, and the command refuses (`read-error`) when none of the chosen traces yields a span. At 500 spans every 5 minutes, 39,500 spans take about 80 runs, 7 to 8 hours (0.3 days), so nothing needs to expire by age.

`expired` is a new value in `telemetry-dispositions.json`. A release from before it reads the file as unreadable, sets it
aside and starts an empty one, so start the backlog only once a rollback past this release is no longer planned.

## The check

INV19 of `fleet-v2 sentinel invariants` fails (`state=failing`) when spans are pending and none was exported for 60 minutes.
`state=not-configured`, `state=nothing-to-send` and `state=sending` are `ok`; a last export in the future is `unknown`. It reads the installation file and the
disposition store, and needs no setting.

## Switch on

1. Install `~/.config/systemd/user/fleet-v2-telemetry.service`. `CURRENT` is the installed release, `STATE` the state
   directory; use the environment files the driver unit already names.

   ```ini
   [Unit]
   Description=fleet-v2 run telemetry sender

   [Service]
   Type=oneshot
   Environment=PATH=%h/.nvm/versions/node/v22.23.3/bin:/usr/local/bin:/usr/bin:/bin
   EnvironmentFile=%h/.config/fleet-v2/installation.env
   EnvironmentFile=%h/.config/fleet-v2/telemetry.env
   ExecStart=/usr/bin/env node CURRENT/apps/cli/dist/bin.js --state-dir STATE telemetry export --last 120 --deadline 120
   Nice=15
   TimeoutStartSec=300
   ```

2. Install `~/.config/systemd/user/fleet-v2-telemetry.timer`:

   ```ini
   [Unit]
   Description=fleet-v2 run telemetry sender every 5 minutes

   [Timer]
   OnBootSec=2min
   OnUnitInactiveSec=5min

   [Install]
   WantedBy=timers.target
   ```

3. `systemctl --user daemon-reload && systemctl --user enable --now fleet-v2-telemetry.timer`
4. After one run, `fleet-v2 telemetry status` shows a new `lastExportAtIso` and more `exported` spans. Only then add
   `FLEET_TELEMETRY_SENDER=process` to the driver's `telemetry.env`. The driver unit reads it at its next restart; it restarts
   itself when the installed release changes.

5. To send the backlog too, add a second line to the service, below the first `ExecStart=`:
   `ExecStart=/usr/bin/env node CURRENT/apps/cli/dist/bin.js --state-dir STATE telemetry export --backlog 500 --deadline 120`

Undo: remove the variable, then `systemctl --user disable --now fleet-v2-telemetry.timer`.

## A failed run

The command prints one JSON line and exits 1, which fails the unit, when spans are still pending, when spans were rejected,
when telemetry is not configured, or when the export was refused (`reason`). The timer starts the next run all the same.
`journalctl --user -u fleet-v2-telemetry.service` holds the line.

## Two senders

Only one export sends at a time, whatever starts it: the timer, a command by hand, or the driver's own exporter. Each takes
`telemetry-dispositions.json.sender` in the state directory from its first read to its last write. One that finds it
held sends nothing and reports `sender-busy`; it never waits, so it never delays the driver. This can happen between steps 3
and 4, while the driver still has its exporter; the next run sends the spans. The next sender takes over the file of one that
died. If `sender-busy` stays while no sender runs, delete that file.

A span is sent twice only when a sender dies, or loses the answer, after the collector took the spans. The span id is the
same both times, and Phoenix keeps the first and ignores the second.
