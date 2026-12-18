import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

// Pages load on demand. When the whole suite runs at once on a busy machine, loading one can take
// longer than the default second, and a test would fail for that reason alone.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
});
