import { bindings, defineConfig } from '@cloudflare/config'

// Local development and preview. Wrangler binds the production database at deploy.
export default defineConfig({
  worker: {
    name: '__name__',
    entrypoint: './src/worker.ts',
    compatibilityDate: '__date__',
    compatibilityFlags: ['nodejs_compat'],
    env: { DB: bindings.d1({ name: '__name__' }) },
    assets: { notFoundHandling: 'single-page-application', runWorkerFirst: ['/*', '!/app/*'] },
  },
})
