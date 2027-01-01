"use client";

import { useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import {
  EmptyState,
  PageHeader,
  RouteChip,
  Select,
  Switch,
} from "@fleet/ui";
import type { QuestionsData } from "./live";
import type { QuestionView } from "./map-question";
import {
  STATE_FILTERS,
  emptyText,
  filterCounts,
  filterOptionText,
  filterQuestions,
  newestFirst,
  parseStateFilter,
  readText,
  summaryText,
  type StateFilter,
} from "./question-view";
import { useAutoRefresh } from "../lanes/use-auto-refresh";
import { OlderQuestions } from "./components/older-questions";
import { QuestionCard } from "./components/question-card";
import styles from "./questions.module.css";

export function QuestionsClient({ data }: { data: QuestionsData }) {
  useAutoRefresh(data.source, data.fallbackReason);
  const stateParam = useSearchParams().get("state");
  const [stateFilter, setStateFilter] = useState<StateFilter>(
    parseStateFilter(stateParam),
  );
  const [blockingOnly, setBlockingOnly] = useState(false);
  const [oneWayOnly, setOneWayOnly] = useState(false);

  const questions: readonly QuestionView[] =
    data.view === "listed" ? data.questions : [];
  const allLoaded = data.view === "listed" && data.allLoaded;
  const ordered = newestFirst(questions);
  const visible = filterQuestions(ordered, {
    state: stateFilter,
    blockingOnly,
    oneWayOnly,
  });
  const counts = filterCounts(questions, allLoaded);

  let body: ReactNode;
  if (data.view === "listed") {
    if (visible.length === 0) {
      body = <EmptyState title={emptyText(questions.length, allLoaded)} />;
    } else {
      body = (
        <ol className={styles.list} aria-label="Owner questions, newest first">
          {visible.map((q) => (
            <li key={q.questionId}>
              <QuestionCard question={q} observedAtIso={data.observedAtIso} />
            </li>
          ))}
        </ol>
      );
    }
  } else if (data.view === "error") {
    body = <p className={styles.muted}>{data.reason}</p>;
  } else {
    body = (
      <p className={styles.muted}>
        The API is not configured, so no questions were read. There is no
        sample question list.
      </p>
    );
  }

  let actions: ReactNode;
  if (data.view === "listed") {
    actions = (
      <RouteChip>
        live · GET /v1/questions · {readText(questions.length, allLoaded)}
      </RouteChip>
    );
  } else if (data.view === "error") {
    actions = <RouteChip variant="gap">error · not read</RouteChip>;
  } else {
    actions = <RouteChip variant="gap">not configured · not read</RouteChip>;
  }

  const metaText = data.view === "listed" ? summaryText(questions) : null;

  return (
    <div className={styles.page}>
      <PageHeader
        title="Questions"
        description="An open two-way question can be answered here after a confirmation; an answer grants, merges and starts nothing. A one-way question is answered only by the owner's signed decision for its linked request."
        actions={actions}
      />
      <p className={styles.meta}>
        {metaText === null ? null : (
          <>
            <span aria-live="polite">{metaText}</span>
            {` · recorded, read ${data.observedAtIso}`}
          </>
        )}
      </p>
      {data.view === "listed" ? (
        <div className={styles.tools}>
          <Select
            label="State"
            inline
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value as StateFilter)}
            aria-label="state filter"
          >
            {STATE_FILTERS.map((f) => (
              <option key={f} value={f}>
                {filterOptionText(f, counts[f])}
              </option>
            ))}
          </Select>
          <Switch
            checked={blockingOnly}
            onChange={setBlockingOnly}
            label="Blocking only"
          />
          <Switch
            checked={oneWayOnly}
            onChange={setOneWayOnly}
            label="One-way only"
          />
        </div>
      ) : null}
      {body}
      <OlderQuestions
        state={stateFilter}
        nextBefore={data.view === "listed" ? data.nextBefore : null}
        fromCursor={data.fromCursor}
      />
    </div>
  );
}
