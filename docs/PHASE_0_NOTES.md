# Phase 0 Environment Notes

- **Node.js:** `v26.15.1` (`C:\Program Files\nodejs\node.exe`)
- **npm:** `11.21.3` (`npm.cmd` used in PowerShell when `ExecutionPolicy` is `Restricted`)
- **Workspaces:** `apps/web` (`@mirro/web`), `apps/worker` (`@mirro/worker`), `packages/shared` (`@mirro/shared`)
- **Cloudflare bindings:** `apps/worker/wrangler.jsonc` includes commented placeholders for Phase 1 (`MirroBoardDO` Durable Object) and Phase 3 (`DB` D1 database). No remote Cloudflare resources are created or deployed in Phase 0.
