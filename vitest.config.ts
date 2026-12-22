import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['tests/shared.test.ts', 'tests/sync.test.ts', 'tests/canvas-model.test.ts'],
          environment: 'node',
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: {
              configPath: './apps/worker/wrangler.jsonc',
            },
          }),
        ],
        test: {
          name: 'workers',
          include: ['tests/worker.test.ts', 'tests/board-do.test.ts'],
        },
      },
    ],
  },
});
