import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { accessibilityViolations, mockApi, renderApp } from './render';

const meta = { body: { name: 'quotering-api', version: '0.1.0', environment: 'test' } };
const ready = {
  body: {
    status: 'ready',
    checks: [
      { name: 'database', ok: true },
      { name: 'job_queue', ok: true },
    ],
  },
};

describe('application shell', () => {
  it('renders navigation landmarks and opens the status page by default', async () => {
    mockApi({ '/api/v1/meta': meta, '/readyz': ready });
    renderApp('/');

    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { level: 1, name: 'System status' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'System status' })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });

  it('offers a skip link as the first keyboard stop', async () => {
    mockApi({ '/api/v1/meta': meta, '/readyz': ready });
    renderApp('/system');
    await userEvent.tab();
    const skip = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skip).toHaveFocus();
    expect(skip).toHaveAttribute('href', '#main-content');
    expect(document.getElementById('main-content')).toBe(screen.getByRole('main'));
  });

  it('shows a not-found page for unknown addresses', () => {
    renderApp('/does-not-exist');
    expect(screen.getByRole('heading', { level: 1, name: 'Page not found' })).toBeInTheDocument();
  });

  it('has no automatically detectable accessibility problems', async () => {
    mockApi({ '/api/v1/meta': meta, '/readyz': ready });
    const { container } = renderApp('/system');
    await screen.findByText('All services running');
    expect(await accessibilityViolations(container)).toEqual([]);
  });
});

describe('system status page', () => {
  it('lists each service when everything is running', async () => {
    mockApi({ '/api/v1/meta': meta, '/readyz': ready });
    renderApp('/system');

    expect(await screen.findByText('All services running')).toBeInTheDocument();
    const list = screen.getByRole('heading', { name: 'Services' }).closest('section');
    expect(list).not.toBeNull();
    const card = within(list as HTMLElement);
    expect(card.getByText('Database')).toBeInTheDocument();
    expect(card.getByText('Background jobs')).toBeInTheDocument();
    expect(card.getByText(/version 0\.1\.0/)).toBeInTheDocument();
  });

  it('reports a dependency problem from a 503 readiness response', async () => {
    mockApi({
      '/api/v1/meta': meta,
      '/readyz': {
        status: 503,
        body: {
          status: 'not_ready',
          checks: [
            { name: 'database', ok: false },
            { name: 'job_queue', ok: false },
          ],
        },
      },
    });
    renderApp('/system');
    expect(await screen.findByText('Service problem')).toBeInTheDocument();
    expect(screen.getAllByText('Not available')).toHaveLength(2);
  });

  it('explains when the API cannot be reached and lets the user retry', async () => {
    const fetchMock = mockApi({
      '/api/v1/meta': new TypeError('Failed to fetch'),
      '/readyz': new TypeError('Failed to fetch'),
    });
    renderApp('/system');

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('The API is not reachable')).toBeInTheDocument();

    const before = fetchMock.mock.calls.length;
    await userEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
  });
});
