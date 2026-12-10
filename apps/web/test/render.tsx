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

export type MockRoute =
  | { status?: number; body: unknown }
  | Error
  | ((body: unknown) => { status?: number; body: unknown });

export interface RecordedCall {
  method: string;
  path: string;
  /** The query string, without the question mark. */
  query: string;
  body: unknown;
  headers: Record<string, string>;
}

/**
 * Stubs `fetch` with canned JSON responses. Keys are a path (any method) or "METHOD path"; the
 * query string is ignored when matching. Unknown requests fail the test loudly. Returns the list
 * of calls made, so tests can assert on what was sent.
 */
export function mockApi(routes: Record<string, MockRoute>) {
  const calls: RecordedCall[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    const path = url.split('?')[0] ?? url;
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({
      method,
      path,
      query: url.split('?')[1] ?? '',
      body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const route = routes[`${method} ${path}`] ?? routes[path];
    if (!route) throw new Error(`Unexpected request: ${method} ${path}`);
    if (route instanceof Error) throw route;
    const result = typeof route === 'function' ? route(body) : route;
    return new Response(JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return Object.assign(spy, { calls });
}

/** Runs axe against the rendered document. Color contrast needs real layout, so it is skipped here. */
export async function accessibilityViolations(container: Element): Promise<string[]> {
  const results = await axe.run(container, {
    rules: { 'color-contrast': { enabled: false } },
  });
  return results.violations.map((v) => `${v.id}: ${v.help}`);
}
