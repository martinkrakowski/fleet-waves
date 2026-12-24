import { useId } from 'react';
import type { ReactNode, TextareaHTMLAttributes } from 'react';
import classes from './Textarea.module.css';

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  label?: ReactNode;
  error?: ReactNode;
  wrapperClassName?: string;
}

export function Textarea({
  label,
  error,
  wrapperClassName,
  id,
  className,
  style,
  ...rest
}: TextareaProps) {
  const generatedId = useId();
  const textareaId = id ?? generatedId;
  const hasError = error != null;
  const errorId = `${textareaId}-error`;
  const describedBy = [rest['aria-describedby'], hasError ? errorId : undefined]
    .filter(Boolean)
    .join(' ');
  return (
    <span
      className={[classes.wrapper, wrapperClassName].filter(Boolean).join(' ') || undefined}
    >
      {label != null ? (
        <label htmlFor={textareaId} className={classes.label}>
          {label}
        </label>
      ) : null}
      <textarea
        {...rest}
        id={textareaId}
        className={[classes.textarea, className].filter(Boolean).join(' ') || undefined}
        style={style}
        aria-invalid={hasError ? true : rest['aria-invalid']}
        aria-describedby={describedBy || undefined}
      />
      {hasError ? (
        <span id={errorId} role="alert" className={classes.error}>
          {error}
        </span>
      ) : null}
    </span>
  );
}
