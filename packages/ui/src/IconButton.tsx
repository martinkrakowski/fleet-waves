import type { CSSProperties, MouseEventHandler, ReactNode } from 'react';
import classes from './IconButton.module.css';

export interface IconButtonProps {
  label: string;
  title?: string;
  onClick?: MouseEventHandler<HTMLButtonElement>;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  /** `aria-expanded` for toggles; omitted renders no attribute. */
  ariaExpanded?: boolean;
  /** `aria-controls` target id for toggles; omitted renders no attribute. */
  ariaControls?: string;
  children: ReactNode;
}

export function IconButton({
  label,
  title,
  onClick,
  disabled = false,
  className,
  style,
  ariaExpanded,
  ariaControls,
  children,
}: IconButtonProps) {
  return (
    <button
      type="button"
      title={title ?? label}
      aria-label={label}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      onClick={onClick}
      disabled={disabled}
      className={[classes.button, className].filter(Boolean).join(' ') || undefined}
      style={style}
    >
      {children}
    </button>
  );
}