import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

const testSecrets = { INVITE_SECRET: 'test-invite-secret', ADMIN_SECRET: 'test-admin-secret' }

// The plugin checks wrangler's required secrets against process.env, before miniflare.bindings are considered.
Object.assign(process.env, testSecrets)

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: { bindings: testSecrets },
    }),
  ],
})
