# Licensing

Fleet Waves is licensed in three tiers. This applies to **new versions only**:
versions published before 2026-12-03 keep the licence they were released under
(MIT), and that does not change.

Copyright holder for every tier is Martin Krakowski (an assignment to
Krakowski Cloud Solutions, LLC is planned; these notices will then be updated).

## Tiers

| Tier | Licence | Where |
| --- | --- | --- |
| Product | [FSL-1.1-ALv2](LICENSE) (Functional Source License, Apache 2.0 future licence) | Conductor, core packages, CLI, API, web, TUI, MCP server, and anything not named below |
| Integration surface | [Apache-2.0](LICENSES/Apache-2.0.txt) | Public contracts customers build against and the scripts they run on their own hosts |
| Hosted operations | Proprietary, all rights reserved (`UNLICENSED`) | `packages/tenancy`, `packages/billing`, `packages/cloud-runtime` (each has its own LICENSE) |

Each version of the Product tier converts to Apache-2.0 two years after it is
made available (the FSL future-licence grant in [LICENSE](LICENSE)).

## Package to tier map

| Path | Tier |
| --- | --- |
| root, `packages/shared`, `packages/brief-knowledge`, `packages/evidence-and-acceptance`, `packages/installation`, `packages/merge-coordination`, `packages/onboarding`, `packages/operator-coordination`, `packages/tooling`, `packages/ui`, `packages/work-execution` | Product |
| `apps/cli`, `apps/api`, `apps/web`, `apps/mcp` | Product |
| `bin/ocm-run`, `bin/agy-run` (run on customers' own hosts; hash-pinned, so no per-file header) | Integration surface (Apache-2.0) |
| `packages/hostd-protocol`, `apps/hostd` (the `fleet-hostd` protocol definitions and the agent run on customers' own hosts; scaffold only, no behaviour yet) | Integration surface (Apache-2.0) |
| `bin/agy-round`, `bin/fleet-host-bootstrap`, `bin/gate-slot`, `bin/kill-worktree-tree` | Product |
| `packages/tenancy`, `packages/billing`, `packages/cloud-runtime` | Hosted operations |

## Integration surface packages

The `fleet-hostd` protocol package (`packages/hostd-protocol`) and agent (`apps/hostd`) are in the Integration surface tier (Apache-2.0). Each carries its own LICENSE. They are a scaffold only; behaviour lands in later changes.

## Hosted operations

The hosted-operations packages are fenced: no new work is added to this public
repository, and they are expected to move to a private repository. Only their
licence metadata is set here.

## Contributions

No outside contributions are accepted until a contribution policy is in place.
