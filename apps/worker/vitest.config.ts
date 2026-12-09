import { defineProject } from 'vitest/config';
import { testEnv } from '../../vitest.shared.ts';

export default defineProject({
  test: {
    name: 'worker',
    environment: 'node',
    include: ['test/**/*.test.ts'],
    env: testEnv(),
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
