import { clsx } from 'clsx';

export interface SpinnerProps {
  size?: 'md' | 'lg';
  /** Announced to screen readers. Omit when nearby text already describes the wait. */
  label?: string;
}

export function Spinner({ size = 'md', label }: SpinnerProps) {
  return (
    <span role={label ? 'status' : undefined}>
      <span className={clsx('qr-spinner', size === 'lg' && 'qr-spinner--lg')} aria-hidden="true" />
      {label ? <span className="qr-visually-hidden">{label}</span> : null}
    </span>
  );
}
