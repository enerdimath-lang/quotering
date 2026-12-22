import { Button, ErrorState } from '@quotering/ui';
import { Component, type ReactNode } from 'react';

/**
 * Shows a way out when a page breaks, in place of an empty screen. The usual cause is a page part
 * that no longer exists after a new version was published, which loading again solves.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { broken: boolean }> {
  override state = { broken: false };

  static getDerivedStateFromError() {
    return { broken: true };
  }

  override render() {
    if (!this.state.broken) return this.props.children;
    return (
      <ErrorState
        title="This page stopped working"
        description="Loading it again usually helps. Anything you saved is safe."
        action={<Button onClick={() => window.location.reload()}>Load the page again</Button>}
      />
    );
  }
}
