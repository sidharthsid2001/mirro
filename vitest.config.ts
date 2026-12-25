import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const migrations = await readD1Migrations(path.join(rootDir, 'apps/worker/migrations'));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: [
            'tests/shared.test.ts',
            'tests/sync.test.ts',
            'tests/canvas-model.test.ts',
            'tests/session-auth.test.ts',
            'tests/workspace-sharing.test.ts',
            'tests/viewport-culling.test.ts',
            'tests/comment-indicators.test.ts',
            'tests/export-templates.test.ts',
          ],
          environment: 'node',
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: {
              configPath: './apps/worker/wrangler.jsonc',
            },
            miniflare: {
              bindings: {
                TEST_MIGRATIONS: migrations,
                ENABLE_EVAL_API: 'true',
                AI_PROVIDER: 'stub',
              },
            },
          }),
        ],
        test: {
          name: 'workers',
          include: [
            'tests/worker.test.ts',
            'tests/board-do.test.ts',
            'tests/auth-eval.test.ts',
            'tests/persistence-history.test.ts',
            'tests/comments-notifications.test.ts',
            'tests/ai-facilitator.test.ts',
          ],
        },
      },
    ],
  },
});
