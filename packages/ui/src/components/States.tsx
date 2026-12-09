import type { ReactNode } from 'react';
import { Spinner } from './Spinner';

export interface StateProps {
  title: string;
  description?: string;
  action?: ReactNode;
}

/** Shown when a list or page has nothing yet. Says what will appear here and how to start. */
export function EmptyState({ title, description, action }: StateProps) {
  return (
    <div className="qr-state">
      <p className="qr-state__title">{title}</p>
      {description ? <p className="qr-state__description">{description}</p> : null}
      {action}
    </div>
  );
}

/** Shown when loading failed. Announced immediately to assistive technology. */
export function ErrorState({ title, description, action }: StateProps) {
  return (
    <div className="qr-state" role="alert">
      <p className="qr-state__title">{title}</p>
      {description ? <p className="qr-state__description">{description}</p> : null}
      {action}
    </div>
  );
}

export function LoadingState({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="qr-state">
      <Spinner size="lg" label={label} />
    </div>
  );
}
