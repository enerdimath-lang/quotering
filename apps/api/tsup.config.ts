import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts'],
  format: 'esm',
  target: 'node22',
  platform: 'node',
  clean: true,
  sourcemap: true,
  // Workspace packages are TypeScript source, so they are compiled into the bundle.
  noExternal: [/^@quotering\//],
  // Every published package stays a normal import resolved from node_modules at run time. Many
  // are CommonJS or native and cannot be inlined into an ES module bundle.
  external: [/^(?!@quotering\/)(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(\/.*)?$/i],
});
