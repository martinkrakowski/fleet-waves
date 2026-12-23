"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Badge, Banner, EmptyState, PageHeader, RouteChip } from "@fleet/ui";
import { canResolveOwnerItem, resolveOwnerItemViaProxy } from "../../lib/api/board-actions";
import { TODO_SIGNAL_KINDS, useChangeSignals } from "../lanes/use-change-signals";
import { ResolveOwnerItemButton } from "../lanes/components/resolve-owner-item-button";
import type { TodoData } from "./live";
import {
  DEFAULT_TODO_FILTER,
  TODO_GROUPS,
  TODO_GROUP_TITLES,
  TODO_KIND_OPTIONS,
  readTodoFilter,
  todoAgeText,
  todoClosedByText,
  todoRowHref,
  todoProjectOptions,
  todoRowLabel,
  readTodoListHeader,
  todoViewModel,
  type TodoFilter,
} from "./todo-model";
import type { OwnerTodoList } from "./todo-wire";
import classes from "./todo.module.css";

interface ResolvedNotice {
  readonly subject: string;
  readonly outcome: "resolved" | "unchanged";
}

/**
 * The success notice is kept here, above the list: the refresh after a
 * successful write removes the row, and may replace the whole list by the
 * empty state. The next successful write replaces the notice.
 */
export function TodoView({ data }: { data: TodoData }) {
  const [notice, setNotice] = useState<ResolvedNotice | null>(null);
  return (
    <div className={classes.page}>
      {notice !== null ? (
        <Banner tone="ok" className={classes.notice}>
          {notice.outcome === "resolved"
            ? "Recorded as resolved: "
            : "Already resolved, nothing was changed: "}
          {notice.subject}
        </Banner>
      ) : null}
      <TodoContent data={data} onResolved={setNotice} />
    </div>
  );
}

interface ResolvedProps {
  readonly onResolved: (notice: ResolvedNotice) => void;
}

function TodoContent({
  data,
  onResolved,
}: Readonly<{ data: TodoData }> & ResolvedProps) {
  if (data.view === "empty") {
    return (
      <div className={classes.page}>
        <EmptyState
          title="No owner to-dos are recorded on this station."
          actions={
            <RouteChip>live · GET /v1/todo · 0 rows</RouteChip>
          }
        />
      </div>
    );
  }

  if (data.view === "error") {
    return (
      <div className={classes.page}>
        <p className={classes.muted}>{data.reason}</p>
        <RouteChip variant="gap">error · not read</RouteChip>
      </div>
    );
  }

  if (data.view === "not-configured") {
    return (
      <div className={classes.page}>
        <p className={classes.muted}>
          The API is not configured or GET /v1/todo is not served, so no to-do
          list was read. There is no sample to-do list.
        </p>
        <RouteChip variant="gap">not configured · not read</RouteChip>
      </div>
    );
  }

  return <TodoListed list={data.list} onResolved={onResolved} />;
}

const FILTER_ALL = "all";

function TodoListed({
  list,
  onResolved,
}: Readonly<{ list: OwnerTodoList }> & ResolvedProps) {
  useChangeSignals({ kinds: TODO_SIGNAL_KINDS, enabled: true });
  const router = useRouter();
  const [filter, setFilter] = useState<TodoFilter>(DEFAULT_TODO_FILTER);
  const header = readTodoListHeader(list);
  const vm = todoViewModel(header.entries, filter);
  const groups = vm.groups;
  const unread = header.unreadSources;
  const projects = todoProjectOptions(header.entries);
  const filtered =
    filter.project !== FILTER_ALL || filter.kind !== FILTER_ALL;

  return (
    <div className={classes.page}>
      <PageHeader
        title="To-do"
        description="What is waiting on the owner, read from GET /v1/todo. The only writes here are Mark done and Withdraw on secret, backup and other items, each confirmed first; nothing here merges, decides, approves or grants anything."
        actions={
          <RouteChip>
            live · GET /v1/todo · {header.rowCount} rows
          </RouteChip>
        }
      />
      {header.parksWithoutItem !== null && header.parksWithoutItem > 0 ? (
        <p className={classes.muted}>
          {header.parksWithoutItem} parks without an owner item: see the board
        </p>
      ) : null}
      {!header.complete ? (
        <p className={classes.muted}>
          Unread sources: {unread.join(", ")}
        </p>
      ) : null}
      <fieldset className={classes.toolbar} aria-label="To-do filters">
        <label className={classes.filterField}>
          <span>Project</span>
          <select
            className={classes.select}
            value={filter.project}
            onChange={(event) =>
              setFilter(
                readTodoFilter({
                  project: event.target.value,
                  kind: filter.kind,
                }),
              )
            }
          >
            <option value={FILTER_ALL}>All projects</option>
            {projects.map((project) => (
              <option key={project} value={project}>
                {project}
              </option>
            ))}
          </select>
        </label>
        <label className={classes.filterField}>
          <span>Kind</span>
          <select
            className={classes.select}
            value={filter.kind}
            onChange={(event) =>
              setFilter(
                readTodoFilter({
                  project: filter.project,
                  kind: event.target.value,
                }),
              )
            }
          >
            <option value={FILTER_ALL}>All kinds</option>
            {TODO_KIND_OPTIONS.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className={classes.reset}
          disabled={!filtered}
          onClick={() => setFilter(DEFAULT_TODO_FILTER)}
        >
          Reset filters
        </button>
      </fieldset>
      {vm.unreadable ? (
        <p className={classes.muted}>The to-do list could not be read.</p>
      ) : null}
      {vm.skipped > 0 ? (
        <p className={classes.muted}>{vm.skipped} rows could not be read.</p>
      ) : null}
      {vm.state === "station-empty" && !vm.unreadable ? (
        <p className={classes.muted}>
          No owner to-dos are recorded on this station.
        </p>
      ) : null}
      {vm.state === "filtered-empty" ? (
        <p className={classes.muted}>
          No rows match these filters; {vm.hiddenCount} hidden.{" "}
          <button
            type="button"
            className={classes.reset}
            onClick={() => setFilter(DEFAULT_TODO_FILTER)}
          >
            Reset filters
          </button>
        </p>
      ) : null}
      <div className={classes.groups}>
        {vm.state !== "rows" ? null : TODO_GROUPS.map((group) => (
          <section key={group} className={classes.group}>
            <h2 className={classes.groupTitle}>
              {TODO_GROUP_TITLES[group]} ({groups[group].length})
            </h2>
            <ol className={classes.list}>
              {groups[group].map((entry) => {
                const href = todoRowHref(entry);
                return (
                  <li key={entry.id} className={classes.row}>
                    <Badge>{todoRowLabel(entry)}</Badge>
                    {href !== null ? (
                      <Link href={href} className={classes.subject}>
                        {entry.subject}
                      </Link>
                    ) : (
                      <span className={classes.subject}>{entry.subject}</span>
                    )}
                    <p className={classes.rowMeta}>
                      {entry.projectId ?? "no project"} ·{" "}
                      {todoAgeText(entry.ageDays)} ·{" "}
                      {todoClosedByText(entry.closedBy)}
                    </p>
                    {entry.commands.length > 0 ? (
                      <div className={classes.commands}>
                        {entry.commands.map((command, index) => (
                          <code key={index} className={classes.command}>
                            {command}
                          </code>
                        ))}
                      </div>
                    ) : null}
                    {canResolveOwnerItem(entry) ? (
                      <div className={classes.rowActions}>
                        <ResolveOwnerItemButton
                          item={entry}
                          onResolve={async (id, action) => {
                            const result = await resolveOwnerItemViaProxy(id, action);
                            if (result.ok) {
                              onResolved({
                                subject: entry.subject ?? "owner item",
                                outcome: result.outcome,
                              });
                            }
                            return result;
                          }}
                          onCompleted={() => router.refresh()}
                        />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </section>
        ))}
      </div>
    </div>
  );
}
