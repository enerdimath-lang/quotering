import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Alert, Button, Card, EmptyState, ErrorState, LoadingState } from '../src/index';

describe('Button', () => {
  it('activates with mouse and keyboard', async () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Save</Button>);
    const button = screen.getByRole('button', { name: 'Save' });
    await userEvent.click(button);
    button.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard(' ');
    expect(onClick).toHaveBeenCalledTimes(3);
  });

  it('defaults to type="button" so it never submits a form by accident', () => {
    render(<Button>Cancel</Button>);
    expect(screen.getByRole('button')).toHaveAttribute('type', 'button');
  });

  it('blocks activation while loading but stays focusable and announces busy', async () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Save
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Save' });
    await userEvent.click(button);
    await userEvent.dblClick(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    button.focus();
    expect(button).toHaveFocus();
  });

  it('blocks activation when disabled', async () => {
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Delete
      </Button>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onClick).not.toHaveBeenCalled();
  });
});

describe('feedback components', () => {
  it('announces errors and warnings assertively and other alerts politely', () => {
    render(
      <>
        <Alert tone="danger" title="Could not save" />
        <Alert tone="success" title="Saved" />
      </>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save');
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
  });

  it('gives loading and error states accessible names', () => {
    render(
      <>
        <LoadingState label="Loading leads" />
        <ErrorState title="Could not load leads" />
        <EmptyState title="No leads yet" description="New enquiries will appear here." />
      </>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Loading leads');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load leads');
    expect(screen.getByText('No leads yet')).toBeInTheDocument();
  });

  it('renders a card title at the requested heading level', () => {
    render(
      <Card title="Services" headingLevel={3}>
        content
      </Card>,
    );
    expect(screen.getByRole('heading', { level: 3, name: 'Services' })).toBeInTheDocument();
  });
});
