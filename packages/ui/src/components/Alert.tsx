import { clsx } from 'clsx';
import type { ReactNode } from 'react';

export interface AlertProps {
  tone?: 'info' | 'success' | 'warning' | 'danger';
  title?: string;
  children?: ReactNode;
}

/** An inline message. Errors and warnings interrupt screen readers; others are announced politely. */
export function Alert({ tone = 'info', title, children }: AlertProps) {
  const urgent = tone === 'danger' || tone === 'warning';
  return (
    <div className={clsx('qr-alert', `qr-alert--${tone}`)} role={urgent ? 'alert' : 'status'}>
      <div>
        {title ? <p className="qr-alert__title">{title}</p> : null}
        {children}
      </div>
    </div>
  );
}
