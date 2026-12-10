"use client";

import { useEffect, useId, useRef } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Button } from './Button';
import { toneClassKey, type SemanticTone } from './tone';
import classes from './AlertBox.module.css';

export interface AlertBoxProps {
  open: boolean;
  tone?: SemanticTone;
  title: ReactNode;
  meta?: ReactNode;
  children: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmDisabled?: boolean;
  /** While true the dialog cannot be dismissed or confirmed again. */
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  className?: string;
  style?: CSSProperties;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export function AlertBox({
  open,
  tone = 'neutral',
  title,
  meta,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  confirmDisabled = false,
  busy = false,
  onConfirm,
  onCancel,
  className,
  style,
}: AlertBoxProps) {
  const titleId = useId();
  const bodyId = useId();
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (!busy) onCancel();
        return;
      }
      if (event.key === 'Tab') {
        const focusable: HTMLElement[] = Array.from(
          dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR) ?? [],
        ).filter((el) => el.closest('[hidden], [aria-hidden="true"]') === null);
        if (focusable.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (active === first || !focusable.includes(active as HTMLElement)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !focusable.includes(active as HTMLElement)) {
          event.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onCancel, busy]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    cancelButtonRef.current?.focus();
    return () => {
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [open]);

  if (!open) return null;

  const toneKey = toneClassKey(tone);
  return (
    <div
      className={classes.backdrop}
      role="presentation"
      style={style}
      // Click outside the dialog cancels; Escape (window keydown listener) is
      // the keyboard equivalent.
      onClick={(event) => {
        if (!busy && event.target === event.currentTarget) onCancel();
      }}
    >
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        className={[classes.dialog, classes[toneKey] ?? classes.toneNeutral, className]
          .filter(Boolean)
          .join(' ') || undefined}
      >
        <p className={classes.title} id={titleId}>
          {title}
        </p>
        <div className={classes.body} id={bodyId}>
          {children}
        </div>
        <div className={classes.footer}>
          {meta != null ? <span className={classes.meta}>{meta}</span> : null}
          <div className={classes.actions}>
            <Button ref={cancelButtonRef} variant="outline" tone="neutral" size="sm" disabled={busy} onClick={onCancel}>
              {cancelLabel}
            </Button>
            <Button
              variant="solid"
              tone={tone === 'neutral' ? 'accent' : tone}
              size="sm"
              disabled={confirmDisabled || busy}
              onClick={onConfirm}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
