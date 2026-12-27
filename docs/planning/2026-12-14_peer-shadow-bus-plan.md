> **Dropped on 2026-12-26.** This plan is kept for reference only; its remaining units will not be built.

# Plan: runner-native peer and shadow messaging bus

Date: 2026-12-14. Status: revised draft for owner approval. Supersedes the design note `peer-shadow-bus-design.md` (2026-12-13).
All line references are at origin/main `92d09b797`.

**Short answer.** A typed, zero-authority message channel in `operator-coordination` lets a primary orchestrator, a shadow agent and the owner exchange notes, bounded consults, advisory holds and system triggers through `@fleet/api`. Version 1 is proven on one host over loopback. Cross-machine use is a second stage behind an explicit owner gate. The bus holds no advisory state of its own for invariants: the Lane Doctor advisory conditions (ADV1-ADV6) are the single advisory model, and the bus only publishes their transitions.

Unit ids in this plan are `PB<number>`. They are unrelated to the ADV playbook names `PB-pass-latency` and `PB-gate-slots`.

## 1. Goal and non-goals

Goals:

1. A primary orchestrator, a shadow agent and the owner can post and read typed messages per project without a shared outbox directory or a tunnel per pair.
2. A bounded consult: the primary asks the shadow one question about a run or attempt and gets a reply or a typed timeout.
3. System triggers (gate failed, review dissent, run parked, merge veto, attempt blocked, and ADV advisory transitions) reach attached sessions as ids and codes only.
4. An advisory hold that every surface shows, and that changes no state machine.
5. Bounded storage and bounded reads from day one.

Non-goals for v1:

- No message is ever an instruction, a lane mutation, a brief change, or a forge or merge grant (`AGENTS.md`: candidate notes never become instructions or authority automatically).
- No invariant diagnosis, re-evaluation or debounce in the bus (owned by ADV).
- No automatic park from a hold (decision D2).
- No unattended hostd diagnosis verb (decision D1).
- No cross-machine traffic before gate G2.
- The lane-bound handoff units `LH1`-`LH7` (`docs/planning/2026-11-27_live-agents-and-status-bus-plan.md` section 3.3) are unchanged. They live in `work-execution` and are journaled per run; this bus is per project and lives in `operator-coordination`.

## 2. What exists today (verified)

### 2.1 Context ownership

- `operator-coordination` has `depends_on: []` and declares `OrchestratorSession`, `OwnerQuestion`, the attention-item ports and use cases, and `ChangeSignalPort` (`.architecture/manifest.yaml:1269-1385`).
- `work-execution` depends on it (`manifest.yaml:359`) and already delegates to `operator-coordination/RecordAttentionItemPort`. Placing the bus in `operator-coordination` keeps the graph acyclic.
- `AttentionItem` records take a pattern-checked kind (`^[a-z][a-z0-9-]{0,63}$`), a closed subject kind list (`work-order`, `run`, `attempt`, `reservation`, `worktree`, `pr`, `project`) and a 1,024-character summary (`packages/operator-coordination/src/domain/attention-item-records.ts`).
- `ChangeSignalKind` is a closed union with no peer-message member (`ChangeSignalPort.out-port.ts`). The API `FeedKind` is likewise closed (`apps/api/server/wiring/changes/change-feed.ts`).

### 2.2 Sessions

- `OrchestratorSessionRecord` (`packages/operator-coordination/src/domain/orchestrator-session-records.ts:38-59`) has `cliKind`, `host`, `projects`, `claims`, `scopes`, `registeredByTokenId` and lease fields. It has no role and no topics.
- The lease is 90 s (`ORCHESTRATOR_SESSION_LEASE_SECONDS`, `domain/entities/OrchestratorSession.ts:33`). The MCP server heartbeats every 30 s (`apps/mcp/src/orchestrator-lifecycle.ts:32-33`).
- `apps/mcp` takes identity from argv only: `--kind`, `--model`, `--host`, `--project`, `--claim`. Unknown flags are refused (`orchestrator-lifecycle.ts`).
- Sessions persist in `<stateDir>/orchestrators.json`, one JSON file rewritten per save.

### 2.3 Transport and clients

- **MCP client.** `apps/mcp/src/client.ts:8-9` `LOOPBACK_URL_PATTERN` accepts `http://127.0.0.1`, `http://localhost` or `http://[::1]` with an explicit port and nothing else. The same file sets a fixed 10 s request timeout (line 75), a 1 MiB response cap (line 76) and `redirect: "error"` (line 181).
- **hostd.** `assertSafeBaseUrl` (`apps/hostd/src/pull-transport.ts:73-86`) accepts `https:` or plain `http:` to a loopback host, and refuses URL credentials, a fragment, a path or a query. The no-redirect rule is the `HttpClient` port contract in the same file. hostd cannot be imported by another app.
- **Runner pull.** The runner pull is `POST /runner/v1/leases`, a short poll: on 204 the transport sleeps `pollIntervalMs` and asks again (`pull-transport.ts:253-268`). There is no held long-poll on that path. The existing held-connection precedent is `GET /v1/changes` (`ChangeStream`, with a cap on open streams).
- **API listen host.** `@fleet/api` refuses to start on a non-loopback listen host unless `FLEET_API_ALLOW_REMOTE=1` (`AGENTS.md`).
- **Scopes.** `FROZEN_SCOPES` has seven members. A `/v1` route with no mapping fails closed for session tokens (`apps/api/server/wiring/route-scopes.ts`). The shared bearer is presented as token id `shared-bearer` with scope `orchestrate` and skips the middleware scope check, so a handler that needs a scope checks `holdsScope` itself (`presented-token.ts`, `middleware/security.ts:91-108`).
- **Token identity.** Session-minted tokens carry a verified `actor`; mintable scopes exclude `orchestrate` (`session-exchange.ts:38-40`).
- **TUI.** `apps/cli/src/tui/input.ts:19` has `TuiInputScreen = 'questions' | 'permissions'`. A write effect is returned only on `y` in `confirming` mode. `printable()` (line 88) strips control characters. The TUI exchanges its session secret for scopes `read`, `message`, `verdict` (`tui/command.ts:83`) and uses a 5 s timeout (`tui/api.ts:14`).
- **Web.** Web writes go through a fixed operation map in `apps/web/src/app/api/write/route.ts`. Every mutating control opens `@fleet/ui` `AlertBox` (`AGENTS.md`, Web UI action rules).
- **Relay.** The existing relay adapter falls back to a local outbox directory (`RelayTransportAdapter.adapter.ts:108-116`), which only works on a shared filesystem.
- **SSHR lanes.** They supply runner liveness (`GET /v1/runners`), `/v1/runner-jobs` under existing scopes, the handler-side `holdsScope` pattern and per-purpose 0600 token files for an out-of-process client. They add no new scope.

### 2.4 Process boundaries

The API, the conductor driver and the sentinel CLI are separate processes. An in-memory structure in the API cannot be written by the driver or the sentinel. The existing answer is `state-write-watcher.ts`: the API stats known store files and treats a foreign write as a change.

### 2.5 How the agents run today

- The primary agy orchestrator is a timer-driven headless tick on the operator host. Each tick is one `--print` call with a time limit. The wrapper skips the tick when a digest of status, findings and open PR heads is unchanged, up to a maximum skip age.
- The wrapper rewrites agy's hook file before every tick with one `PreToolUse` allow-list hook.
- agy runs terminal commands in a sandbox with no network unless the call sets `BypassSandbox`.
- The Claude shadow tick is hourly and passes `--strict-mcp-config`. Interactive Claude Code sessions are the only long-lived sessions.

Consequence: a held `fleet_peer_wait` only helps a long-lived session. For a tick-driven session, delivery is at the next tick, and the tick digest must include the unread peer cursor or the tick is skipped while messages wait.

### 2.6 Storage lessons

- The action journal reached 61 MB as one JSON array that was read, parsed and rewritten whole on each write, before it moved to segments (`packages/work-execution/src/infrastructure/adapters/journal-segments/`).
- The status plan measured 4 to 4.7 GB peak RSS from full parses of multi-MB files (`2026-11-27_live-agents-and-status-bus-plan.md` section 2).
- The bus therefore starts segmented and never offers an unbounded read.

### 2.7 Invariants

- `invariant-checks.ts` defines INV1-INV17; ADV5 adds INV18.
- `fleet-v2 sentinel invariants --doctor` exists.
- ADV1-ADV6 are approved and not yet on main.

## 3. Shape

### 3.1 Topology, version 1 (one host, loopback)

```mermaid
flowchart LR
  subgraph Host["Operator host (v1)"]
    Primary["primary session (agy tick or interactive CLI)"]
    Shadow["shadow session (Claude tick or interactive CLI)"]
    MCPp["apps/mcp --role primary"]
    MCPs["apps/mcp --role shadow"]
    TUI["fleet-v2 tui: Peers screen"]
    Driver["conductor driver"]
    Sentinel["sentinel + ADV advisories"]
    API["@fleet/api /v1/peers/* (loopback)"]
    Log["peers/<projectId>/ segments"]
    Primary <-->|stdio| MCPp
    Shadow <-->|stdio| MCPs
    MCPp -->|http loopback| API
    MCPs -->|http loopback| API
    TUI -->|http loopback| API
    API <--> Log
    Driver -->|trigger publication, file lock| Log
    Sentinel -->|advisory transitions, file lock| Log
  end
```

The segment log is the source of truth. The API holds a small tail cache for cursor reads and wakes waiters two ways: immediately on its own writes, and within one watcher interval (target 1 s) on a write by the driver or the sentinel. No surface gets a write path that skips the domain validators.

In stage 2 the same clients use `https://` to a remote API (section 3.8). Nothing else in the picture changes.

### 3.2 Sessions: role and topics

Add to `OrchestratorSessionRecord` and the `apps/mcp` argv:

- `role`: `'primary' | 'shadow' | 'observer'`, default `'observer'`.
  - At most one active `primary` per project. A second claim is refused with `role-taken` while the first lease is live.
  - Up to 4 shadows per project.
- `topics`: a closed list of trigger codes the session wants.
- Presence is derived from the lease, never stored.
- An ambient post to a role with no live session is stored and returns `{ stored: true, presence: 'absent' }`. Tick-driven sessions are absent most of the time and must still receive it.
- Only a consult fails fast, with `no-active-shadow`.

### 3.3 `PeerMessageRecord`

| Field | Type | Rule |
|---|---|---|
| `seq` | number | Strictly increasing per project; assigned under the project's file lock, never by the caller. |
| `messageId` | string | Caller-minted id and idempotency key. Same id and same digest returns the stored record; same id and a different digest is refused. |
| `correlationId` | string or null | Ties a `consult-reply` to its `consult-request`. |
| `depth` | 0, 1 or 2 | Incremented on each agent-to-agent reply; above 2 is refused with `peer-depth-exceeded`. An owner post starts at 0. |
| `sender` | `{ kind: 'orchestrator', orchestratorId, role }`, `{ kind: 'owner', actor }` or `{ kind: 'system', source }` | Never read from the request body. An orchestrator sender is the registered session named in the route, accepted only when the presenting token id equals that session's `registeredByTokenId` (the heartbeat rule). An owner sender is the session token's verified `actor`. A system sender is set by the in-process publisher. |
| `target` | role (`primary`, `shadow`, `all`) or one session id | Routing only. |
| `kind` | `note`, `hypothesis`, `consult-request`, `consult-reply`, `hold-advisory`, `hold-clear`, `system-trigger` | Closed list. `system-trigger` is refused on every HTTP route. |
| `trigger` | code or null | For `system-trigger` only: `gate-failed`, `review-dissent`, `run-parked`, `merge-veto`, `attempt-blocked`, `advisory-open`, `advisory-escalated`, `advisory-recovered`. |
| `urgency` | `ambient` or `interrupt` | `interrupt` also sets the recipient's local pulse (section 3.7). |
| `subject` | closed optional ids | `workOrderId`, `runId`, `attemptId`, `headSha`, `checkCode`, `invariantId`, `advisoryId`. Ids and codes only. |
| `summary` | string | Plain text, at most 4 KiB, decoded with `snapshotPlainData`. Refused, not redacted, when any `LANE_DIFF_SECRET_PATTERNS` rule matches. Empty for `system-trigger`. |

Design requirements:

- Every reader treats `summary` as untrusted text. The TUI passes it through `printable()`. The web renders escaped plain text with no link execution. The MCP envelope labels it as peer-provided text.
- Where two sessions are registered under the same token id, the record carries `senderBinding: 'shared-token'`. Gate G2 requires one token per session.

### 3.4 Storage and retention (decision D3)

- **Layout.** Per project: `<stateDir>/peers/<projectId>/` holds an active segment, a small head file (last `seq`, active segment name, counts) and archived segments named by their first `seq`. `schemaVersion: 1` on every line.
- **Rotation.** The active segment rotates at 5,000 messages or 4 MiB, whichever comes first. Rotation is a rename under the lock; nothing is rewritten.
- **Retention.** Archived segments are kept to a default of 20 per project, then the oldest is removed.
- **Read bounds.** A read returns at most 64 messages or 256 KiB and touches at most one segment.
  - A cursor older than the active segment returns a typed `cursor-expired` with `oldestSeq`. It never triggers an archive scan.
  - Archive reads exist only as an explicit CLI verb that names one segment.
- **Corrupt line.** The line is quarantined to a side file with a reason code and the read continues. A corrupt head file is rebuilt from the active segment only.
- **Implementation.** The adapter is modelled on `journal-segments/segmented-journal.ts`. It is written inside `operator-coordination` because that context depends on no other.

### 3.5 Interaction modes

**Explicit messages.** `fleet_peer_send` posts a `note`, `hypothesis`, `hold-advisory` or `hold-clear`. It never blocks.

**Bounded consult.** `fleet_peer_consult` appends a `consult-request` and holds the response for a `consult-reply` with the same `correlationId`.

- Default wait is 45 s, capped at 120 s.
- On timeout it returns `{ pending: true, correlationId }`. A late reply still arrives through the inbox.
- With no live shadow lease it returns `no-active-shadow` at once.

**Advisory hold (decision D2).** A `hold-advisory` from a shadow or the owner does three things and nothing else:

1. Raises one attention item of kind `peer-hold-advisory` on a `run`, `work-order` or `project` subject.
2. Appears in every MCP tool envelope as an active hold.
3. Sets the interrupt pulse for the primary.

It parks nothing, stops nothing and blocks no merge. `hold-clear` clears the attention item through `ClearAttentionItemPort`. The hard stop remains the conductor halt (`POST /v1/runs/halt`, scope `operate`); the TUI and web say so next to the hold control.

**System triggers.** Two sources, one channel:

- **Non-invariant triggers (PB4, PB7).** `gate-failed`, `review-dissent`, `run-parked`, `merge-veto`, `attempt-blocked`.
  - Published by an adapter at the point where the fact is already recorded, for example beside `LaneRunParkNoticePort`.
  - Debounced by the bus, keyed `(projectId, trigger, subject id)`, cooldown default 60 s, set in installation policy.
  - A suppressed repeat increments a counter on the stored entry instead of adding a message.
  - `review-dissent` means a review receipt with a `blocker` or `major` finding; the entry carries counts and severities, no finding text.
- **Invariant advisories (PB8).** The ADV model is the only place an invariant condition is opened, escalated, recovered, backed off or acknowledged.
  - The bus subscribes to the ADV transitions that already notify (open, escalate, recover).
  - It writes exactly one `system-trigger` per transition, with `invariantId` and `advisoryId`, and `messageId` derived from the advisory id and transition.
  - It applies no cooldown, reads no verdicts and stores no advisory state.
  - Acknowledgement stays `fleet-v2 sentinel advisory ack <id>` (ADV3). Owner escalation stays INV18 (ADV5).
  - If ADV is not running, no invariant entry appears on the bus.

### 3.6 API surface (after SSHR-L5b)

| Route | Scope | Notes |
|---|---|---|
| `GET /v1/peers/messages?projectId=&after=` | `read` | Bounded page (section 3.4). |
| `POST /v1/peers/messages` | `message` | Sender derived as in section 3.3; refuses `system-trigger`. |
| `POST /v1/peers/pull` | `read` | Held up to 25 s; 204 when idle; capped number of held requests per token and in total, with a typed refusal above the cap. |
| `POST /v1/peers/consult` | `message` | Held up to the consult cap. |

Each handler checks `holdsScope` itself, following the SSHR-L3b pattern, so the shared bearer does not skip it. Error bodies are fixed and never echo input. No new scope is added.

### 3.7 Wake-up

- **Long-lived session.** `apps/mcp` keeps one background pull open and caches unread counts. Every `fleet_*` tool result carries `_peerInbox: { unread, interrupt, holds }`. `fleet_peer_wait` returns when a message arrives. Wake latency is immediate for a post made through the API, and up to the watcher interval for a trigger written by the driver or the sentinel.
- **Mid-streak notice.** When an `interrupt` arrives, `apps/mcp` writes a 0600 pulse file under the runtime directory containing `seq`, `kind` and one subject id, with no prose. `fleet-v2 peer hook-check` does one local `lstat`: absent exits 0; present prints a fixed-template line telling the agent to call `fleet_peer_read`, which clears the pulse. The hook makes no network call.
- **Tick-driven session.** Delivery is at the next tick. Section 3.9 covers how.

### 3.8 Cross-machine (stage 2, behind gate G2)

- `apps/mcp` and the TUI accept `https://` to a remote host under the same rule as hostd `assertSafeBaseUrl`. The rule is duplicated with pinned test vectors, as hostd already does for the runner guard patterns.
- Remote acceptance needs an explicit argv opt-in on the client and `FLEET_API_ALLOW_REMOTE=1` on the API. Until both are set, v1 behaviour is unchanged.
- Requirements before G2:
  - one token per session, so no `shared-token` binding;
  - token files per purpose at mode 0600;
  - the pull cap proven under a proxy idle timeout;
  - the SSHR runner transport in service.

### 3.9 agy reachability (PB0) and fallbacks

PB0 is a read-only spike that runs before PB10 is briefed. It answers, on the operator host with the deployed agy version:

1. Does a headless tick load MCP servers, and from which configuration?
2. Is an MCP server that agy launches inside or outside the no-network sandbox? The probe is one existing read-only tool call (`fleet_capabilities`) against the loopback API. It must not register a session; confirm how before running.
3. Does an allow-listed terminal command with `BypassSandbox` reach the loopback API?
4. Does the `PreToolUse` allow-list hook see MCP tool calls, under what tool name, and would it classify `fleet_peer_send` as a write?
5. Does agy support a `PostToolUse` hook, and can that hook read a 0600 file in the runtime directory?
6. What is the MCP server's lifetime within a tick, and what does one register and retire per tick cost in `orchestrators.json`?

Outcome and route:

| PB0 result | Route for the primary |
|---|---|
| A. MCP server reaches the API | PB10 and PB11 as designed. The tick digest adds the unread cursor (PB12, small). |
| B. MCP cannot, an allow-listed command can | agy uses `fleet-v2 peer inbox` and `peer send` (PB11 CLI verbs) through the allow-list. No MCP pump for agy. |
| C. Neither | Tick wrapper relays (PB12). Before the tick it fetches the inbox outside the sandbox into a 0600 file agy can read, and adds the unread cursor to the digest. After the tick it validates an outbox file with a closed schema and posts it. Latency is the tick cadence. |
| D. Read-only variant of C | `fleet-v2 peer inbox` reads the segment log directly from the state directory, which needs no network. Replies go by route C. |

PB0 writes its result into this plan's decision table. PB10, PB11 and PB12 are briefed from that row.

#### PB0 probe results

Probe metadata:

- Date (UTC): 2026-12-14.
- Deployed `agy` version observed: none; the `agy` binary was not present on the executing host, so Q1 could not start.
- Control check (host-side loopback `@fleet/api` `/health`, outside any sandbox): unreachable; no API instance answered, so no probe outcome could be distinguished from an offline API.
- `<stateDir>/orchestrators.json` baseline: not taken; with no reachable API and no `agy` binary, Q2 was not attempted and no state file was read or written by the probe.

Results table:

| Question | Observed | Result | Implication for PB10-PB12 |
|---|---|---|---|
| Q1: headless tick loads MCP servers, and from which configuration? | The `agy` binary was not present on the executing host; `--version` and `--help` could not be run. | unknown | Cannot confirm MCP config propagation; Q2 must not be attempted on an assumption. |
| Q2: MCP server reaches the loopback API (`fleet_capabilities` -> `GET /v1/capabilities`), session-free? | Not attempted: Q1 is unknown and the `/health` control was unreachable, so a failure could not be attributed to sandbox blocking rather than an offline API. | inconclusive | Session-free registration precondition remains unconfirmed; no probe session was registered. |
| Q3: allow-listed `BypassSandbox` terminal command reaches the loopback API? | Not attempted: the control check was unreachable, so the result could not be distinguished from an offline API. | inconclusive | Route B cannot be selected on this evidence. |
| Q4: `PreToolUse` hook sees MCP calls; how would it classify `fleet_peer_send`? | Not attempted: no deployed `agy` to inspect hook behaviour against. | unknown | Hook integration for PB10/PB11 stays unresolved until observed on the operator host. |
| Q5: `PostToolUse` supported in headless `--print` ticks; can it read a 0600 runtime file? | Not attempted: no deployed `agy` to inspect. | unknown | Route C/D 0600 file relay design remains unvalidated. |
| Q6: MCP server lifetime within one tick and `orchestrators.json` rewrite cost per tick? | Not attempted: no tick could be run and no state file was measured. | unknown | Per-tick churn mitigation remains unquantified. |

Chosen route (D7): open (blocked: probe-agy-unavailable; secondary refusal reason probe-api-unreachable-control). No route A, B, C or D is selected. PB10, PB11 and PB12 remain unbriefed. PB0 must be re-run on the operator host with the deployed `agy` binary and a running loopback `@fleet/api` before D7 can be decided.


### 3.10 Human surfaces

**TUI (primary surface).**

- New screen `'peers'` in the pure input machine.
- Presence header from sessions, a feed through `printable()`, and compose with a target of `@shadow`, `@primary` or `@all`.
- `i` toggles interrupt; `h` raises or clears a hold on a run.
- A write effect is emitted only on `y` in `confirming`. The token is the existing in-memory exchanged token with `message` scope.

**Web.**

- A peer drawer on `/conductor`.
- Reads go through the server side. Writes are new entries in the fixed write-operation map.
- Every control opens `AlertBox`. The body states what the action does (appends an advisory message or raises an advisory hold), what it does not do (no park, no stop, no merge effect, no brief change), and whether the live route is configured.

## 4. Units

Each unit is one lane of about 45 minutes, red-first. Tiers follow the draft; PB1 stays Tier 2 because it owns the secret refusal.

| Unit | What | Paths | Tier | After | Stage |
|---|---|---|---|---|---|
| `PB0` | Spike: agy MCP and sandbox reachability probe, results table, chosen route (section 3.9). Read-only plus one probe call; no product code. Probe run of 2026-12-14 blocked: probe-agy-unavailable and probe-api-unreachable-control; route table in section 3.9; D7 stays open. | this plan (decision table), operator notes | 1 | none | now |
| `PB1` | Pure domain: `PeerMessageRecord`, validators, depth cap, target routing, idempotency digest, secret-shape refusal | `packages/operator-coordination/src/domain` | 2 | none | now |
| `PB2` | Session `role` and `topics` (record, entity, register use case, one-primary rule); manifest ports and use cases (`SendPeerMessage`, `PullPeerMessages`, `ConsultPeer`, `PublishPeerTrigger`); `yarn sync` | `.architecture/manifest.yaml`, `packages/operator-coordination` | 2 | `PB1` | now |
| `PB3` | Segmented `PeerChannelRepositoryAdapter`: file lock, head file, rotation at 5,000 messages or 4 MiB, archive retention, bounded reads, `cursor-expired`, quarantine | `packages/operator-coordination/src/infrastructure/adapters` | 2 | `PB2` | now |
| `PB4` | Trigger publication: pure debounce reducer for the five non-invariant triggers and `PublishPeerTriggerUseCase` | `packages/operator-coordination` | 2 | `PB3` | now |
| `PB5` | API `GET` and `POST /v1/peers/messages`, `POST /v1/peers/pull`: held-request cap, foreign-write wake, scope entries, handler scope checks | `apps/api/server` | 2 | `PB3`, SSHR-L5b | 1 |
| `PB6` | API `POST /v1/peers/consult`; sender-binding and kind-by-sender matrix; presence fail-fast; hold attention item raise and clear | `apps/api/server`, `packages/operator-coordination` | 2 | `PB5` | 1 |
| `PB7` | Wire the five non-invariant trigger sources to `PublishPeerTriggerPort` (ids and codes only) | `packages/work-execution`, `apps/cli/src/composition` | 2 | `PB4`, SSHR-L5b (shared composition files) | 1 |
| `PB8` | ADV advisory source: publish open, escalate and recover transitions as `system-trigger`; no debounce, no state | `packages/work-execution`, `apps/cli/src/sentinel.ts` | 2 | `PB4`, ADV2, ADV3 | 1 |
| `PB9` | `apps/mcp` client: per-call timeout and abort for held requests; base-URL rule aligned with hostd behind an argv opt-in; pinned vectors | `apps/mcp/src/client.ts` | 2 | SSHR-L5b | 1 |
| `PB10` | `apps/mcp`: `--role` and `--topic` argv, background pull pump, `_peerInbox` envelope, `fleet_peer_send`, `fleet_peer_read`, `fleet_peer_wait`, `fleet_peer_consult`, `fleet_peer_reply` | `apps/mcp/src` | 2 | `PB6`, `PB9`, `PB0` result | 1 |
| `PB11` | Pulse file writer; CLI `fleet-v2 peer hook-check`, `peer inbox`, `peer send`; hook recipes runbook | `apps/mcp/src`, `apps/cli/src`, `docs/runbooks` | 2 | `PB10` | 1 |
| `PB12` | Tick integration in the private fleet repo: unread cursor in the tick digest and prompt; relay per the PB0 route. Lands with or after ADV6, which edits the same wrapper | private fleet repo | 1 | `PB0`, `PB11`, ADV6 | 1 |
| `PB13` | TUI `'peers'` screen: feed, presence, compose and hold state machine with `y` confirm | `apps/cli/src/tui` | 2 | `PB6` | 1 |
| `PB14` | Web `/conductor` peer drawer with `AlertBox` confirmations and write-map entries | `apps/web` | 2 | `PB6` | 1 |
| `PB15` | One-host proof: end-to-end test on loopback (post, pull, consult, hold, trigger, rotation) and the G1 checklist runbook | `apps/api/test`, `docs/runbooks` | 1 | `PB7`, `PB8`, `PB10`-`PB13` | gate G1 |
| `PB16` | Cross-machine enablement: TUI base-URL rule, one-token-per-session check at register, remote runbook | `apps/cli/src/tui`, `apps/api/server`, `docs/runbooks` | 2 | G1, G2 | 2 |
| deferred | hostd `shadow.diagnose` verb (draft `PB10`) | `packages/hostd-protocol`, `apps/hostd` | 2 | decision D1 | not in v1 |

Mapping from the draft:

| Draft unit | Revised units |
|---|---|
| `PB4` | `PB5`, `PB6` |
| `PB5` | `PB4`, `PB7`, `PB8` |
| `PB6` | `PB9`, `PB10` |
| `PB7` | `PB11` |
| `PB8` | `PB13` |
| `PB9` | `PB14` |
| `PB10` | deferred |

## 5. Decisions

| Id | Decision | Status |
|---|---|---|
| D1 | The hostd `shadow.diagnose` verb is out of v1. Revisit after the ADV report shows doctor accuracy. | locked |
| D2 | `hold-advisory` is purely advisory in v1: attention item, inbox flag, hook notice. No automatic park. Any later automatic park needs an explicit owner approval per project. The conductor halt remains the hard stop. | locked |
| D3 | Rolling window per project: rotate at 5,000 messages or 4 MiB, archived segments, bounded reads. Reason: the 61 MB journal lesson (section 2.6). | locked |
| D4 | One advisory model: ADV owns invariant conditions; the bus publishes ADV transitions and debounces only the five non-invariant triggers. | locked |
| D5 | Version 1 is proven on one host over loopback (gate G1) before any cross-machine work (gate G2, explicit owner go). | locked |
| D6 | Sequencing: `PB1`-`PB4` may start now; API, MCP, TUI and web units start after SSHR-L5b merges. | locked |
| D7 | Route for the primary agy session (A, B, C or D in section 3.9). | open; blocked by `PB0` (probe-agy-unavailable, probe-api-unreachable-control); PB10-PB12 unbriefed |
| D8 | Whether a CLI `peer send` may write the log directly on one host (sender recorded as the CLI actor from the composition root) or must always go through the API. Plan assumes through the API. | open |

Gates:

- **G1 (one-host proof).** `PB15` passes, and one real session pair on the operator host completes:
  - a consult;
  - a hold raise and clear;
  - one trigger of each of the five kinds;
  - one ADV transition;
  - one rotation, with reads staying within bounds.
- **G2 (cross-machine).** Owner go, after G1, with the section 3.8 requirements met.

## 6. Design requirements for safety

- A message grants nothing. No use case in any context reads the peer log to make an authorization, dispatch, park, merge or brief decision. A manifest constraint states this, and `lint:arch` enforces the dependency direction.
- Sender identity comes from the presenting token and the registered session, never from the body.
- `system-trigger` can be written only in process.
- Summaries with a secret shape are refused at the boundary and never stored. No token, URL or credential path appears in a message, a pulse file, a log line or an error body.
- Model-written text is never executed and never passed as argv. Hook output is a fixed template with ids only.
- Held requests are capped per token and in total. Every refusal has a typed reason code.
- Examples in briefs and runbooks use placeholder ids only.

## 7. Risks

| Risk | Mitigation |
|---|---|
| The primary's MCP server cannot reach the API from inside the agent sandbox | `PB0` runs first; four routes are defined; `PB10` is not briefed until D7 is set. |
| Tick-driven sessions never see an interrupt in time | Stated limit of v1: delivery at tick cadence. The digest includes the unread cursor (`PB12`). Interactive sessions get the pulse. |
| The tick is skipped while messages wait | `PB12` adds the cursor to the digest. `PB15` tests it. |
| Two advisory mechanisms drift apart | D4: the bus holds no invariant state. `PB8` is a pure mapping with a test that every bus entry has a matching ADV transition. |
| Trigger flood fills an agent's context | Debounce with a suppressed-repeat counter (`PB4`); ids and codes only; page caps. |
| Agent-to-agent reply loops | Depth cap of 2; consult timeout; per-session post rate limit with a typed refusal. |
| Log growth and read cost | D3 window; one-segment reads; `cursor-expired` instead of archive scans. |
| Session file churn from per-tick register and retire | Measured in `PB0` item 6. If material, tick sessions adopt the existing identity instead of registering anew. |
| Host tool-call timeouts shorter than a consult hold | Default wait of 45 s; `pending` result; late reply through the inbox. |
| File overlap with SSHR-L5b and ADV6 | `PB7` waits for SSHR-L5b; `PB12` lands with or after ADV6. |
| Held requests exhaust API connections | Caps and typed refusal in `PB5`; pull hold limited to 25 s. |

## 8. Order

1. **Now.** `PB0` runs in parallel with the chain `PB1` -> `PB2` -> `PB3` -> `PB4`.
2. **After SSHR-L5b merges.** `PB5` -> `PB6`. In parallel: `PB7`, `PB9`.
3. **After ADV2 and ADV3 merge.** `PB8`.
4. **After `PB6`, `PB9` and D7.** `PB10` -> `PB11` -> `PB12`. In parallel after `PB6`: `PB13`, `PB14`.
5. **`PB15`, then gate G1.**
6. **Gate G2, then `PB16`.**

A unit whose dependency is unmerged tests against a fake of the contract in section 3.

## Hard to undo

- The record schema (`schemaVersion: 1`) and the segment layout, once real messages exist.
- The route paths and the `_peerInbox` envelope key, once agents depend on them.
- The session record gaining `role` and `topics`: older readers must tolerate the fields.

## Assumptions

- ADV2 emits a transition event at open, escalate and recover that an adapter can subscribe to. If it only writes the store, `PB8` reads the store's transition rows instead.
- SSHR-L5b merges before the API units are briefed, and the handler-side scope pattern from SSHR-L3b is on main.
- Archive retention of 20 segments per project is acceptable; the owner may change the number.
- The watcher interval of 1 s is an acceptable wake delay for out-of-process triggers.
- A probe call in `PB0` can be made without registering a session.

## Challenge this

- Is a held pull worth building while both agents are tick-driven, or should v1 ship only the inbox, the envelope and the CLI verbs, and add the pump at G2?
- Should `PB7` reuse the existing park attention items instead of adding a second notice for the same park?
- Is one primary per project right when a conductor session and an agy session both coordinate the same project?
- Does D8 (direct CLI write on one host) remove enough moving parts to be worth the weaker sender binding?
