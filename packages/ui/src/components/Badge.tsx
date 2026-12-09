import { clsx } from 'clsx';
import type { ReactNode } from 'react';

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export interface BadgeProps {
  tone?: Tone;
  children: ReactNode;
}

/** A short status label. Meaning is carried by the text; color only reinforces it. */
export function Badge({ tone = 'neutral', children }: BadgeProps) {
  return <span className={clsx('qr-badge', `qr-badge--${tone}`)}>{children}</span>;
}
