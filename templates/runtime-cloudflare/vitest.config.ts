import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url' // preset:app
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin'
import react from '@vitejs/plugin-react' // preset:app
import { defineConfig } from 'vitest/config'
import { TEST_KEY } from './test/workers/key.js'
// kit:imports

// Two projects, one app: `node` runs every test on Node; `workers` runs test/workers inside workerd, over D1 brought
// up by the files in migrations/ (`pnpm migrations` writes them)
// A third, `web`, runs the browser app's tests in happy-dom // preset:app
export default defineConfig(async () => ({
  test: {
    projects: [
      { test: { name: 'node', include: ['src/**/*.test.ts', 'test/**/*.test.ts', 'sdk/test/**/*.test.ts'], exclude: ['test/workers/**', '**/node_modules/**'] } },
      {
        plugins: [
          cloudflareTest({
            // Tests never reach Cloudflare: a binding like AI would otherwise open a session in whatever account wrangler is logged into
            remoteBindings: false,
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: { bindings: { API_KEYS: `tester:${createHash('sha256').update(TEST_KEY).digest('hex')}`, TEST_MIGRATIONS: await readD1Migrations('./migrations') } },
          }),
        ],
        test: { name: 'workers', include: ['test/workers/**/*.test.ts'], setupFiles: ['./test/workers/apply-migrations.ts'] },
      },
      { plugins: [react()], resolve: { alias: { '@': fileURLToPath(new URL('./web', import.meta.url)) } }, test: { name: 'web', include: ['web/**/*.test.tsx'], environment: 'happy-dom' } }, // preset:app
    ],
  },
}))
