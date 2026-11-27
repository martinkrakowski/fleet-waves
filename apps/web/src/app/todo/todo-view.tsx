"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { Badge, EmptyState, PageHeader, RouteChip, Select } from "@fleet/ui";
import type { TodoData } from "./live";
import {
  TODO_GROUPS,
  TODO_GROUP_TITLES,
  TODO_KIND_FILTERS,
  filterTodoEntries,
  groupTodoEntries,
  todoAgeText,
  todoClosedByText,
  todoProjects,
  todoRefreshSource,
  todoRowHref,
  todoRowLabel,
  todoUnreadSources,
  type TodoKindFilter,
} from "./todo-model";
import { useAutoRefresh } from "../lanes/use-auto-refresh";
import { useChangeSignals } from "../lanes/use-change-signals";
import classes from "./todo.module.css";

export function TodoView({ data }: { data: TodoData }) {
  const refresh = todoRefreshSource(
    data.view,
    data.view === "error" ? data.reason : undefined,
  );
  useAutoRefresh(refresh.source, refresh.fallbackReason);
  useChangeSignals({
    kinds: ["owner-item", "question"],
    enabled: data.view !== "not-configured",
  });

  const [projectFilter, setProjectFilter] = useState("all");
  const [kindFilter, setKindFilter] = useState<TodoKindFilter>("all");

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
          GET /v1/todo is not served yet, so no to-do list was read. There is
          no sample to-do list.
        </p>
        <RouteChip variant="gap">not configured · not read</RouteChip>
      </div>
    );
  }

  const list = data.list;
  const projects = todoProjects(list.entries);
  const visible = filterTodoEntries(list.entries, {
    project: projectFilter,
    kind: kindFilter,
  });
  const hiddenCount = list.entries.length - visible.length;
  const groups = groupTodoEntries(visible);
  const unread = todoUnreadSources(list);

  let body: ReactNode;
  if (list.entries.length === 0) {
    body = <EmptyState title="No owner to-dos are recorded on this station." />;
  } else if (visible.length === 0) {
    body = (
      <EmptyState
        title={`The filter hides ${hiddenCount}.`}
        description="Nothing matches the active project or kind filter."
      />
    );
  } else {
    body = (
      <div className={classes.groups}>
        {TODO_GROUPS.map((group) => (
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
                  </li>
                );
              })}
            </ol>
          </section>
        ))}
      </div>
    );
  }

  return (
    <div className={classes.page}>
      <PageHeader
        title="To-do"
        description="What is waiting on the owner, read from GET /v1/todo. Read-only: nothing here merges, decides, approves or grants anything."
        actions={
          <RouteChip>
            live · GET /v1/todo · {list.entries.length} rows
          </RouteChip>
        }
      />
      {typeof list.parksWithoutItem === "number" &&
      list.parksWithoutItem > 0 ? (
        <p className={classes.muted}>
          {list.parksWithoutItem} parks without an owner item: see the board
        </p>
      ) : null}
      {!list.complete ? (
        <p className={classes.muted}>
          Unread sources: {unread.join(", ")}
        </p>
      ) : null}
      <div className={classes.tools}>
        <Select
          label="Project"
          inline
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value)}
          aria-label="project filter"
        >
          <option value="all">All projects</option>
          {projects.map((project) => (
            <option key={project} value={project}>
              {project}
            </option>
          ))}
        </Select>
        <Select
          label="Kind"
          inline
          value={kindFilter}
          onChange={(e) =>
            setKindFilter(e.target.value as TodoKindFilter)
          }
          aria-label="kind filter"
        >
          {TODO_KIND_FILTERS.map((kind) => (
            <option key={kind} value={kind}>
              {kind}
            </option>
          ))}
        </Select>
        {hiddenCount > 0 && list.entries.length > 0 ? (
          <span className={classes.filterNote} aria-live="polite">
            The filter hides {hiddenCount}.
          </span>
        ) : null}
      </div>
      {body}
    </div>
  );
}
