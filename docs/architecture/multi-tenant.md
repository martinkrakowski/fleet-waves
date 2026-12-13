# Multi-tenant architecture design

Owner decision of 2026-12-13: the hosted multi-tenant offering is an architecture
update to fleet-waves itself, not a separate project. This document maps that
update onto the existing hexagonal architecture described in
[architecture.md](../architecture.md) and the contracts in
`.architecture/manifest.yaml`.

This document captures design intent only. It contains no code changes, no
manifest changes and no live activation. Nothing described here grants live
dispatch, host administration, real data migration or deployment authority.

## Licence boundary

The runner agent (`apps/hostd`) and the job protocol (`packages/hostd-protocol`)
are licensed under `Apache-2.0`. The packages `packages/tenancy`,
`packages/billing` and `packages/cloud-runtime` are not covered by the root
licence: each declares `UNLICENSED` and is proprietary. Only the remaining
packages and apps fall under the root licence (`FSL-1.1-ALv2`), so do not rely on
it for those three packages.

## Cell model

A cell is one control plane paired with isolated, disposable runner sandboxes.
The control plane is `apps/api`, `apps/cli` and their composition roots. Each
sandbox executes work on behalf of one organisation at a time. Workers remain
disposable, while control-plane records persist.

## Bounded contexts and tenant scoping

The following existing contexts gain tenant scoping: `work-execution`,
`evidence-and-acceptance`, `brief-knowledge`, `operator-coordination` and
`merge-coordination`.

Tenant scoping enters each context through a tenancy port. That port sits beside
the existing repository ports in the application layer. Each consuming context
declares the contract it needs on its own side, and an infrastructure adapter
delegates to `tenancy` at the composition root. The declared dependency direction
stays acyclic:

- `work-execution` → `evidence-and-acceptance`, `brief-knowledge`,
  `operator-coordination` (unchanged).
- No core context imports `tenancy`, `billing` or `cloud-runtime`.
- No context gains a vendor dependency.

What the manifest already declares:

- `tenancy` (supporting, `depends_on: []`) owns organisation, project, membership,
  tenant data key and forge installation entities. It has an organisation
  repository port, a membership repository port, a forge installation repository
  port, and KMS, admission gate and tenant key ports.
- `billing` (supporting, `depends_on: []`) is a scaffold. It owns usage metering
  and plan structure records and declares no entities, ports or adapters yet.
- `cloud-runtime` (supporting, `depends_on: []`) holds hosted infrastructure
  adapters. Its declared outbound ports are `InstallationTokenBrokerPort` and
  `KmsSignerPort`.

## Identity and API scopes

Caller identity resolves to exactly one organisation and one role within it. A
request that cannot be resolved to an organisation is refused. It is never
assigned to a default organisation.

The API defines seven scopes as design intent. Caller identity resolves to an
organisation and a role, and each role is granted a set of scopes. A request
that needs a scope the caller's role does not hold is refused like any other
missing-authority request. The scopes are:

| Scope | Grants |
| --- | --- |
| `org:read` | Read organisation, project and membership records within the caller's organisation. |
| `org:admin` | Create and update organisations, projects and memberships; manage tenancy configuration. |
| `work:read` | Read work orders, attempts, lane runs and lane plans within the caller's organisation. |
| `work:dispatch` | Create, dispatch and cancel work orders and lane runs. |
| `evidence:write` | Submit evidence, record assessments, and accept or reject delivered work. |
| `forge:operate` | Drive forge actions through the forge ports and manage forge App installations. |
| `audit:export` | Run read-only audit exports of authority and lifecycle records. |

These names and grants are design intent, not a route implementation or a token
format. They are settled and enforced in the identity slice (slice 3). This
document does not define route wiring or token encoding.

## Forge App boundary

The forge App installation boundary sits beside the existing forge ports:
`ForgeReadPort`, `ForgeActionPort`, `ForgeEvidencePort`, `ForgeMergeReadPort`,
`ForgeRulesetReadPort`, `MergeForgeActionPort`, and `cloud-runtime`'s
`InstallationTokenBrokerPort`.

App credentials and short-lived installation tokens stay out of domain code and
out of sandboxes. The installation token broker issues tokens per request, within
the requested organisation, repository and permission scope. Forge installation
records are owned by `tenancy`.

## Storage behind existing ports

The existing local file-backed repository adapters stay supported. Relational
adapters sit later behind exactly the same repository ports, so no use case
changes when storage changes. Those ports include `WorkOrderRepositoryPort`,
`AttemptRepositoryPort`, `LaneRunRepositoryPort`, `LanePlanRepositoryPort`,
`EvidenceAssessmentRepositoryPort`, `KnowledgeEntryRepositoryPort`,
`ProjectProfileRepositoryPort`, `OrganizationRepositoryPort`,
`MembershipRepositoryPort`, `ForgeInstallationRepositoryPort`, and related stores.

## Pull-runner transport

The runner path is already on `main`. It consists of `apps/hostd`,
`packages/hostd-protocol`, and the `apps/api` `/runner` routes. Those routes are
mounted only when `FLEET_RUNNER_DIGEST_FILE` is set. Proxy peers are restricted by
`FLEET_RUNNER_TRUSTED_PROXIES`.

Sandboxes pull leases and post frames. The control plane does not accept inbound
connections into a sandbox.

## Metering

Metering is host-minted, append-only usage rows owned by the `billing` context.
Usage is never trusted from sandbox self-reporting.

## Audit export

Audit export is a read-only, bounded and idempotent export of authority and
lifecycle records. The export carries no credential material and no client
content.

## What stays out of the sandbox

The following never enter a sandbox:

- provider credentials;
- forge App private keys;
- KMS key material;
- control-plane databases;
- other organisations' data;
- host administration authority.

## Implementation slices

The slices run in dependency order. Each lists the bounded contexts it touches.

1. Tenancy port and canary (`tenancy`, `work-execution`, `evidence-and-acceptance`, `brief-knowledge`, `operator-coordination`).
2. Relational adapters (`tenancy`, `work-execution`, `evidence-and-acceptance`, `brief-knowledge`, `operator-coordination`, `merge-coordination`).
3. Identity (`tenancy`, `operator-coordination`, `apps/api`).
4. Forge App and webhook wake (`tenancy`, `cloud-runtime`, `work-execution`, `evidence-and-acceptance`).
5. Sandbox and scheduler (`cloud-runtime`, `work-execution`, `apps/hostd`, `packages/hostd-protocol`).
6. Key handling (`tenancy`, `cloud-runtime`).
7. Metering (`billing`, `work-execution`).
8. Audit export (`operator-coordination`, `work-execution`, `evidence-and-acceptance`).
9. Web operate and onboarding (`apps/web`, `apps/api`, `tenancy`, `operator-coordination`).

## Design refusals

Every refusal below is a design rule. Every unknown state is treated as a
non-success, never as an implicit pass.

- **Cross-tenant or missing organisation scope** returns a typed refusal, such as
  `invalid-request`, or the uniform `key-not-usable` or `not-found` without
  revealing whether a record exists in another tenant. It never falls back to a
  default organisation.
- **Unreadable file or store**, including a symlinked or missing configuration,
  returns `unreadable` or `unavailable`. It never returns an empty list or a
  healthy default.
- **Malformed record, `null`, a non-array where an array is expected, or a throwing
  getter at a boundary** returns `invalid-request` or `invalid-record` after a
  single-pass snapshot decode. It never mutates state.
- **Failed or empty command, or runner transport error** returns `unavailable` or
  retains the reservation for reconciliation. An empty response or a missing exit
  report is never a success.
- **Timeout or exhausted budget**, whether a gate wait, an API call or a metering
  cap, returns `timeout`, `budget-exhausted` or `budget-unknown` when the ledger is
  unreadable. It never continues silently past the cap.
- **Missing optional port method**, such as an optional notifier, audit exporter or
  billing sink, returns `unavailable` or `not-configured` and records the gap. A
  missing port is never a completed delivery or a zero usage count.
- **Unknown state**, such as an unrecognised decision, lease, licence or forge
  status, stays blocked or unknown. It never becomes ready, pass or ok.

Verification of these refusals belongs to the implementation slices: slice 1
(`tenancy` canary contract tests), slices 1 and 2 (repository adapter contract
tests), slices 1 to 6 (boundary contract tests), slice 5 (`apps/hostd` and
`packages/hostd-protocol` pull-runner contract tests), slice 7 (metering contract
tests), slices 7 and 8 (optional port contract tests), and slices 1, 3 and 4
(unknown-state contract tests).

## Open decisions

The following owner decisions remain pending. This document records them by
identifier only.

`D1`, `D3`, `D4`, `D5`, `D6`, `D7`, `D8`, `D9`, `D10`, `FC-D11`, `FC-D12`,
`FC-D13`, `FC-D14`, `FC-D15`, `FC-D16`, `FC-D17`, `FC-D18`, `FC-D19`, `FC-D20`,
`FC-D21`, `FC-D22`.
