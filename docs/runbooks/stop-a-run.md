# Stop a run while the conductor driver is running

_Status: operator runbook._

`fleet-v2 conductor stop <runId>` records a stop intent only when no driver
lease is live. While `conductor run --live` holds the lease, the command
prints `{"outcome":"refused","reason":"driver-lease-live"}` and exits 1.
Nothing is queued: run it again once the driver has gone.

The driver lease lasts 90 seconds and a heartbeat renews it. On SIGINT or
SIGTERM the driver finishes the pass in flight and only then releases its
leases and exits. With several runs accepting at once a pass can take many
minutes, longer than a typical service stop timeout. That wait is expected.

## Sequence

1. Stop the driver service (or send SIGINT or SIGTERM to the driver process).
   Make sure the stop timeout of the service manager is longer than a pass, or
   it may kill the driver before it settles.
2. Wait until the driver has exited and its lease is released or lapsed.
   Check with the read-only `fleet-v2 conductor status`: it prints the driver
   lease. Poll it until it shows no live lease. This can take many minutes.
3. Record the stop: `fleet-v2 conductor stop <runId>`. It is graceful by
   default; `--force` stops the running lane now. Use `--revision <n>` to
   pin the run revision. Exit 0 means recorded.
4. Start the driver again. It obeys the recorded stop.

If step 3 still answers `driver-lease-live`, the driver is still running or its
lease has not lapsed yet (up to 90 seconds after an abrupt exit). Wait and
retry.

`conductor halt` is a different control: it pauses the driver's external
actions and never stops a running lane.
