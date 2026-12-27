"use client";

import { useState, type ReactNode } from "react";
import {
  Badge,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  PageHeader,
  RouteChip,
  Select,
  Table,
  TableContainer,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
} from "@fleet/ui";
import type { SeatsData } from "./live";
import type { SeatChainRole, SeatRecordView } from "./map-seats";
import { SEAT_CHAIN_ROLES } from "./map-seats";
import { useAutoRefresh } from "../lanes/use-auto-refresh";
import styles from "./seats.module.css";

type RoleFilter = "all" | SeatChainRole;

const ROLE_FILTERS: readonly RoleFilter[] = ["all", ...SEAT_CHAIN_ROLES];

function billingLabel(billing: SeatRecordView["billing"]): string {
  if (billing === "plan") {
    return "plan (estimate)";
  }
  if (billing === "mismatch") {
    return "unknown (mismatch)";
  }
  return billing;
}

function healthBadge(seat: SeatRecordView, inUnhealthyList: boolean): ReactNode {
  return inUnhealthyList || seat.health === "unhealthy" ? (
    <Badge
      tone="failed"
      title={
        inUnhealthyList
          ? `${seat.id} is listed in unhealthySeatIds`
          : `${seat.id} is marked ${seat.health} by the installation`
      }
    >
      <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 5v9" />
        <path d="M12 17.5v.01" />
      </svg>
      unhealthy
    </Badge>
  ) : (
    <Badge tone="active" title={`${seat.id} is healthy per the installation`}>
      <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 12l5 5 11-11" />
      </svg>
      healthy
    </Badge>
  );
}

function PreviewBody({ data }: { data: Extract<SeatsData, { view: "listed" }> }) {
  const preview = data.preview;
  if (preview.status === "none") {
    return null;
  }
  if (preview.status === "refused" || preview.status === "unavailable") {
    return (
      <Card className={styles.preview}>
        <CardHeader
          title="Next-seat preview"
          subtitle={
            preview.status === "refused"
              ? "The preview read was refused."
              : "The preview read failed; the catalog above is unaffected."
          }
        />
        <CardBody>
          <p className={styles.muted}>{preview.reason}</p>
        </CardBody>
      </Card>
    );
  }
  const next = preview.next;
  return (
    <Card className={styles.preview}>
      <CardHeader
        title="Next-seat preview"
        subtitle={`Advisory only · read ${next.asOfIso}${
          next.busyUnknown === true ? " · busy state unknown" : ""
        }`}
      />
      <CardBody>
        <dl className={styles.previewList}>
          <div className={styles.previewRow}>
            <dt>Outcome</dt>
            <dd className={styles.mono}>
              {next.outcome}
              {next.pinReason !== null ? ` (${next.pinReason})` : ""}
            </dd>
          </div>
          <div className={styles.previewRow}>
            <dt>Seat</dt>
            <dd className={styles.mono}>
              {next.seat === null ? "none" : `${next.seat.id} · ${next.seat.model}`}
            </dd>
          </div>
          <div className={styles.previewRow}>
            <dt>Fallback chain</dt>
            <dd className={styles.mono}>
              {next.fallbackChain.length === 0
                ? "none"
                : next.fallbackChain
                    .map(
                      (entry) =>
                        `${entry.id} (${entry.costClass} · ${billingLabel(entry.billing)})`,
                    )
                    .join(" → ")}
            </dd>
          </div>
          <div className={styles.previewRow}>
            <dt>Skipped</dt>
            <dd className={styles.mono}>
              {next.skipped.length === 0
                ? "none"
                : next.skipped
                    .map((entry) => {
                      const extras = [
                        entry.untilIso !== null ? `until ${entry.untilIso}` : null,
                        entry.observationId !== null
                          ? `observation ${entry.observationId}`
                          : null,
                      ].filter((extra) => extra !== null);
                      return (
                        entry.id +
                        " (" +
                        entry.reason +
                        (extras.length > 0 ? "; " + extras.join(", ") : "") +
                        ")"
                      );
                    })
                    .join(", ")}
            </dd>
          </div>
          <div className={styles.previewRow}>
            <dt>Ticket</dt>
            <dd className={styles.mono}>
              {next.ticket === null
                ? "none"
                : `read ${next.ticket.read} · revision ${next.ticket.revision} · advisory`}
            </dd>
          </div>
          {next.startingSeatLine !== null ? (
            <div className={styles.previewRow}>
              <dt>Starting seat</dt>
              <dd className={styles.mono}>{next.startingSeatLine}</dd>
            </div>
          ) : null}
        </dl>
      </CardBody>
    </Card>
  );
}

export function SeatsClient({ data }: { data: SeatsData }) {
  useAutoRefresh(data.source, data.fallbackReason);
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");

  let body: ReactNode;
  let metaText: string | null = null;
  if (data.view === "listed") {
    const catalog = data.catalog;
    const unhealthyIds = new Set(catalog.unhealthySeatIds);
    const chainSeatIds = new Set(
      catalog.chains
        .filter((chain) => roleFilter === "all" || chain.role === roleFilter)
        .flatMap((chain) => chain.seatIds),
    );
    const visibleSeats =
      roleFilter === "all"
        ? catalog.seats
        : catalog.seats.filter((seat) => chainSeatIds.has(seat.id));
    const activeChains = catalog.chains.filter(
      (chain) => roleFilter === "all" || chain.role === roleFilter,
    );

    if (catalog.seats.length === 0) {
      body = (
        <EmptyState title="No seats configured." description="The installation declares no seats. Seat writes stay in the CLI." />
      );
    } else if (visibleSeats.length === 0) {
      body = (
        <EmptyState
          title={`Nothing matches this filter: ${catalog.seats.length} ${
            catalog.seats.length === 1 ? "seat is" : "seats are"
          } configured; the ${roleFilter} chain names none of them.`}
        />
      );
    } else {
      body = (
        <>
          <TableContainer>
            <Table aria-label="Installation seat catalog">
              <Thead>
                <Tr>
                  <Th mono>Seat id</Th>
                  <Th>Model</Th>
                  <Th>Tool</Th>
                  <Th mono>Cost class</Th>
                  <Th>Billing</Th>
                  <Th>Health</Th>
                </Tr>
              </Thead>
              <Tbody>
                {visibleSeats.map((seat) => (
                  <Tr key={seat.id}>
                    <Td mono strong>
                      {seat.id}
                    </Td>
                    <Td mono>{seat.model}</Td>
                    <Td mono>{seat.tool}</Td>
                    <Td mono>{seat.costClass}</Td>
                    <Td>{billingLabel(seat.billing)}</Td>
                    <Td>{healthBadge(seat, unhealthyIds.has(seat.id))}</Td>
                  </Tr>
                ))}
              </Tbody>
            </Table>
          </TableContainer>
          <Card className={styles.chains}>
            <CardHeader
              title="Role chains"
              subtitle="The order each role walks through the declared seats."
            />
            <CardBody>
              <ul className={styles.chainsList}>
                {activeChains.map((chain) => (
                  <li key={chain.role}>
                    <span className={styles.chainRole}>{chain.role}</span>
                    <span className={styles.mono}>
                      {chain.seatIds.length === 0
                        ? "no seats"
                        : chain.seatIds.join(" → ")}
                    </span>
                  </li>
                ))}
              </ul>
            </CardBody>
          </Card>
        </>
      );
    }
    metaText = `${catalog.seats.length} ${
      catalog.seats.length === 1 ? "seat" : "seats"
    } · ${catalog.unhealthySeatIds.length} unhealthy · rotate: ${
      catalog.policy.rotate.length === 0
        ? "fixed order"
        : catalog.policy.rotate.join(", ")
    } · cooldown ${catalog.policy.cooldownMinutes} min`;
  } else if (data.view === "absent") {
    body = (
      <EmptyState
        title="No seat catalog on this station."
        description="The API answered: it carries no installation seat catalog. Nothing was invented here."
      />
    );
  } else if (data.view === "unknown") {
    body = (
      <EmptyState
        title="Seat catalog state unknown."
        description="The API could not determine whether a catalog exists. It is never read as an empty list."
      />
    );
  } else if (data.view === "error") {
    body = <p className={styles.muted}>{data.reason}</p>;
  } else {
    body = (
      <p className={styles.muted}>
        The API is not configured, so no seats were read. There is no sample
        seat catalog.
      </p>
    );
  }

  let actions: ReactNode;
  if (data.view === "listed") {
    actions = <RouteChip>live · GET /v1/seats</RouteChip>;
  } else if (data.view === "absent") {
    actions = <RouteChip>absent · GET /v1/seats</RouteChip>;
  } else if (data.view === "unknown") {
    actions = <RouteChip>unknown · GET /v1/seats</RouteChip>;
  } else if (data.view === "error") {
    actions = <RouteChip variant="gap">error · not read</RouteChip>;
  } else {
    actions = <RouteChip variant="gap">not configured · not read</RouteChip>;
  }

  return (
    <div className={styles.page}>
      <PageHeader
        title="Seats"
        description="The installation's seat catalog and the advisory next-seat preview. Strictly read-only: seat writes (seats free-tier, seats observe) stay in the CLI."
        actions={actions}
      />
      <p className={styles.meta}>
        {metaText === null ? null : (
          <>
            <span aria-live="polite">{metaText}</span>
            {` · read ${data.observedAtIso}`}
          </>
        )}
      </p>
      {data.view === "listed" && data.catalog.seats.length > 0 ? (
        <div className={styles.tools}>
          <Select
            label="Role"
            inline
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as RoleFilter)}
            aria-label="role filter"
          >
            {ROLE_FILTERS.map((role) => (
              <option key={role} value={role}>
                {role}
              </option>
            ))}
          </Select>
        </div>
      ) : null}
      {body}
      {data.view === "listed" ? <PreviewBody data={data} /> : null}
      <p className={styles.note}>
        Read-only view. To change seats or record an observation, use the CLI:{" "}
        <code>fleet-v2 seats free-tier status</code>
      </p>
    </div>
  );
}
