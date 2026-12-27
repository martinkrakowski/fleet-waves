"use client";

import { createElement, useEffect, useState } from "react";
import styles from "../lanes.module.css";

export type ClockState = {
  startMinutes: number;
  elapsed: number;
};

function usableStartMinutes(startMinutes: number): number {
  return typeof startMinutes === "number" &&
    Number.isFinite(startMinutes) &&
    startMinutes >= 0
    ? startMinutes
    : 0;
}

function usableElapsed(elapsed: number): number {
  return typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0
    ? elapsed
    : 0;
}

export function advanceClock(
  previous: ClockState,
  startMinutes: number,
): ClockState {
  const usableStart = usableStartMinutes(startMinutes);
  if (previous?.startMinutes !== usableStart) {
    return { startMinutes: usableStart, elapsed: 1 };
  }
  return {
    startMinutes: usableStart,
    elapsed: usableElapsed(previous.elapsed) + 1,
  };
}

export function clockText(startMinutes: number, elapsed: number): string {
  const total = usableStartMinutes(startMinutes) * 60 + usableElapsed(elapsed);
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

export function LiveClock({ startMinutes }: { startMinutes: number }) {
  const [clock, setClock] = useState<ClockState>(() => ({
    startMinutes: usableStartMinutes(startMinutes),
    elapsed: 0,
  }));
  useEffect(() => {
    const timer = setInterval(() => {
      setClock((previous) => advanceClock(previous, startMinutes));
    }, 1000);
    return () => clearInterval(timer);
  }, [startMinutes]);
  const elapsed =
    clock.startMinutes === usableStartMinutes(startMinutes) ? clock.elapsed : 0;
  return createElement(
    "span",
    { className: `${styles.mono} ${styles.clock}` },
    clockText(startMinutes, elapsed),
  );
}