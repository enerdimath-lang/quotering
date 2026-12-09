import { defineConfig } from 'drizzle-kit';

// Only `generate` and `check` are used; they read the schema source and never connect to a
// database. Migrations are applied by `npm run db:migrate`.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './drizzle',
});
