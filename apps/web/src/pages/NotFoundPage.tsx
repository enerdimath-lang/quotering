import { EmptyState, PageHeader } from '@quotering/ui';
import { Link } from 'react-router';

export function NotFoundPage() {
  return (
    <>
      <PageHeader title="Page not found" />
      <EmptyState
        title="There is nothing at this address"
        description="The link may be out of date, or the page may have moved."
        action={<Link to="/">Go to the start page</Link>}
      />
    </>
  );
}
