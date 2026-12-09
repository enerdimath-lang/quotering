import type { ReactNode } from 'react';

export interface PageHeaderProps {
  title: string;
  description?: string;
  actions?: ReactNode;
}

/** The single `h1` of a page. */
export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <header className="qr-page-header">
      <div>
        <h1 className="qr-page-header__title">{title}</h1>
        {description ? <p className="qr-page-header__description">{description}</p> : null}
      </div>
      {actions ? <div className="qr-page-header__actions">{actions}</div> : null}
    </header>
  );
}
