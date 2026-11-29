// Bundles the server to plain JS for production (node server-dist/index.js). Packages stay in node_modules.
import { build } from 'esbuild'

await build({
  entryPoints: ['server/index.ts', 'server/db/migrate.ts', 'server/scripts/create-admin.ts'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  packages: 'external',
  outdir: 'server-dist',
  entryNames: '[name]',
})
