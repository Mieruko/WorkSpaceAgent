import type { ButtonHTMLAttributes } from 'react'

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Accessible name; also the tooltip unless `title` is given. */
  label: string
  danger?: boolean
  pressed?: boolean
}

/** Icon-only button: always labelled for screen readers and tooltips. */
export function IconButton({ label, danger, pressed, className, title, children, ...rest }: Props): JSX.Element {
  return (
    <button
      type="button"
      className={`icon-btn${danger ? ' icon-btn--danger' : ''}${pressed ? ' icon-btn--pressed' : ''}${className ? ` ${className}` : ''}`}
      aria-label={label}
      aria-pressed={pressed}
      title={title ?? label}
      {...rest}
    >
      {children}
    </button>
  )
}
