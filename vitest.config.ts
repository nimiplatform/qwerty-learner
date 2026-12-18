import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const repoRoot = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(repoRoot, 'src'),
    },
  },
  define: {
    REACT_APP_DEPLOY_ENV: JSON.stringify(''),
    LATEST_COMMIT_HASH: JSON.stringify('test'),
  },
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
  },
})
