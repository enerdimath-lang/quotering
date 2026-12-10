import type { ReactNode } from 'react';

export interface TableProps {
  /** Names the table for assistive technology. */
  caption: string;
  columns: string[];
  children: ReactNode;
}

/** A data table that scrolls sideways on narrow screens instead of breaking the page layout. */
export function Table({ caption, columns, children }: TableProps) {
  return (
    <div className="qr-table-wrap" role="region" aria-label={caption} tabIndex={0}>
      <table className="qr-table">
        <caption className="qr-visually-hidden">{caption}</caption>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column} scope="col">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
