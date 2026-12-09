import { clsx } from 'clsx';
import type { ReactNode } from 'react';

export interface CardProps {
  title?: string;
  /** Heading level for the title, chosen to fit the page outline. */
  headingLevel?: 2 | 3 | 4;
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
}

export function Card({ title, headingLevel = 2, actions, className, children }: CardProps) {
  const Heading = `h${headingLevel}` as const;
  return (
    <section className={clsx('qr-card', className)}>
      {title || actions ? (
        <header className="qr-card__header">
          {title ? <Heading className="qr-card__title">{title}</Heading> : <span />}
          {actions}
        </header>
      ) : null}
      <div className="qr-card__body">{children}</div>
    </section>
  );
}
