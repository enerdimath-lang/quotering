import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '../..', '');
  const target = env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:4000';
  // In development the browser talks to one origin and Vite forwards API calls, so the session
  // cookie is first-party exactly as it is in production behind a reverse proxy.
  const proxy = Object.fromEntries(
    ['/api', '/healthz', '/readyz'].map((path) => [path, { target, changeOrigin: false }]),
  );
  return {
    plugins: [react()],
    server: { port: 5173, strictPort: true, proxy },
    preview: { port: 5173, proxy },
    build: { sourcemap: true, target: 'es2022' },
  };
});
