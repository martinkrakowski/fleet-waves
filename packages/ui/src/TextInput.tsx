import { useId } from 'react';
import type { InputHTMLAttributes, ReactNode, Ref } from 'react';
import classes from './TextInput.module.css';

export interface TextInputProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: ReactNode;
  inline?: boolean;
  wrapperClassName?: string;
  ref?: Ref<HTMLInputElement>;
}

export function TextInput({
  label,
  inline,
  wrapperClassName,
  id,
  className,
  style,
  ref,
  ...rest
}: TextInputProps) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  return (
    <span
      className={[
        classes.wrapper,
        inline && classes.wrapperInline,
        wrapperClassName,
      ]
        .filter(Boolean)
        .join(' ') || undefined}
    >
      {label != null ? (
        <label htmlFor={inputId} className={classes.label}>
          {label}
        </label>
      ) : null}
      <input
        id={inputId}
        ref={ref}
        className={[classes.input, className].filter(Boolean).join(' ') || undefined}
        style={style}
        {...rest}
      />
    </span>
  );
}
