import type { CSSProperties, ReactNode } from 'react';
import classes from './Card.module.css';

export interface CardProps {
  children: ReactNode;
  padded?: boolean;
  title?: ReactNode;
  className?: string;
  style?: CSSProperties;
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

export interface CardHeaderProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
  style?: CSSProperties;
}

export interface CardBodyProps {
  children: ReactNode;
  flush?: boolean;
  className?: string;
  style?: CSSProperties;
  /** Optional keyboard-accessible scroll-region attributes. */
  tabIndex?: number;
  role?: string;
  'aria-label'?: string;
}

export interface CardFooterProps {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}

/**
 * Composable card surface on semantic tokens (`--bg-surface`,
 * `--border-color`, `--radius-card`, `--shadow-card`).
 */
export function Card({
  children,
  padded = false,
  title,
  className,
  style,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: CardProps) {
  return (
    <section
      className={[classes.card, padded && classes.padded, className]
        .filter(Boolean)
        .join(' ') || undefined}
      style={style}
      aria-label={ariaLabel || undefined}
      aria-labelledby={ariaLabelledBy || undefined}
    >
      {title ? <h2 className={classes.title}>{title}</h2> : null}
      {children}
    </section>
  );
}

export function CardHeader({
  title,
  subtitle,
  actions,
  children,
  className,
  style,
}: CardHeaderProps) {
  return (
    <header
      className={[classes.header, className].filter(Boolean).join(' ') || undefined}
      style={style}
    >
      {(title != null || subtitle != null) && (
        <div className={classes.headerText}>
          {title != null ? <h3 className={classes.title}>{title}</h3> : null}
          {subtitle != null ? <p className={classes.subtitle}>{subtitle}</p> : null}
        </div>
      )}
      {children != null ? <div className={classes.headerText}>{children}</div> : null}
      {actions != null ? <div className={classes.actions}>{actions}</div> : null}
    </header>
  );
}

export function CardBody({
  children,
  flush = false,
  className,
  style,
  tabIndex,
  role,
  'aria-label': ariaLabel,
}: CardBodyProps) {
  return (
    <div
      className={[classes.body, flush && classes.bodyFlush, className]
        .filter(Boolean)
        .join(' ') || undefined}
      style={style}
      tabIndex={tabIndex}
      role={role}
      aria-label={ariaLabel}
    >
      {children}
    </div>
  );
}

export function CardFooter({ children, className, style }: CardFooterProps) {
  return (
    <footer
      className={[classes.footer, className].filter(Boolean).join(' ') || undefined}
      style={style}
    >
      {children}
    </footer>
  );
}