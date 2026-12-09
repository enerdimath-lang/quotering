import { QueryClient } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router';
import { App } from '../src/App';

export function renderApp(path = '/') {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App queryClient={queryClient} />
    </MemoryRouter>,
  );
}

/** Stubs `fetch` with canned JSON responses keyed by path. Unknown paths fail the test loudly. */
export function mockApi(routes: Record<string, { status?: number; body: unknown } | Error>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const path =
      typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    const route = routes[path];
    if (!route) throw new Error(`Unexpected request to ${path}`);
    if (route instanceof Error) throw route;
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

/** Runs axe against the rendered document. Color contrast needs real layout, so it is skipped here. */
export async function accessibilityViolations(container: Element): Promise<string[]> {
  const results = await axe.run(container, {
    rules: { 'color-contrast': { enabled: false } },
  });
  return results.violations.map((v) => `${v.id}: ${v.help}`);
}
