import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@hiveio/lite-account': fileURLToPath(new URL('./packages/lite-account/index.ts', import.meta.url))
    }
  },
  test: {
    include: ['packages/*/lib/**/*.test.ts', 'service/test/**/*.test.ts'],
    environment: 'node'
  }
});
