# Mirro

A real-time collaborative whiteboard with CRDT synchronization and an AI facilitator.

> **Project status:** Initial documentation and architecture planning. The features below are planned and are not represented as implemented until verified in the application.

Mirro is being built for the AccioJob India AI Open Round 2 challenge. It aims to provide an infinite collaborative canvas where teams can brainstorm, run retrospectives, and design systems together, with edits synchronized in real time and AI assistance available on demand.

## Planned capabilities

- Workspaces, boards, share links, and server-enforced roles.
- Infinite canvas with sticky notes, shapes, text, connectors, and frames.
- Real-time collaboration using a CRDT, including presence and reconnect support.
- Offline editing, persistence, snapshots, and version history.
- Comments and mentions on board objects.
- AI-assisted sticky-note clustering, text-to-diagram, and board summaries.

## Planned technology direction

The initial architecture is planned around a TypeScript web client, Cloudflare Workers API, Durable Objects for per-board realtime coordination, D1 for relational application data, Yjs for collaborative state, and an asynchronous AI integration. These choices will be validated during implementation against current platform limits and the challenge's evaluation requirements.

## Feature status

| Area                                     | Status                                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------------------- |
| Public repository                        | Complete                                                                                  |
| Initial project documentation            | In progress                                                                               |
| Authentication and workspace permissions | Phase 3 Complete (D1 schema, bearer token hashes, workspaces, share links, WS tickets)    |
| Canvas interactions                      | Phase 2 Complete (Infinite pan/zoom, 6 object types, transforms, undo/redo)               |
| CRDT realtime synchronization            | Phase 1 POC Complete (Extended with granular `objects` map, `Y.Text`, live cursors)       |
| Offline support and persistence          | Phase 4 Complete (IndexedDB + DO SQLite updates, snapshots, compaction & version history) |
| Comments and mentions                    | Planned                                                                                   |
| AI facilitator                           | Planned                                                                                   |
| Deployment and evaluation endpoints      | Evaluation API Complete locally (`ENABLE_EVAL_API` gated); remote deployment planned      |

## Local setup

### Prerequisites

- Node.js `v26.15.1` (or `>=22.19.0`)
- npm (`npm.cmd` in Windows PowerShell if `ExecutionPolicy` is `Restricted`)

### Install and run

```powershell
npm.cmd install
```

### Apply local D1 migrations

Before running the Worker locally with authentication/evaluation APIs, apply the D1 schema locally:

```powershell
cd C:\Projects\mirro\apps\worker
npx.cmd wrangler d1 migrations apply mirro-db --local
```

Run the Cloudflare Worker API locally (`http://127.0.0.1:8787`):

```powershell
npm.cmd run dev:worker
```

Run the React + Vite frontend (`http://localhost:5173/`):

```powershell
npm.cmd run dev:web
```

### Local D1 migrations

Before running the Worker locally for the first time (or after pulling new SQL migrations), apply D1 migrations in `apps/worker`:

```powershell
Set-Location C:\Projects\mirro\apps\worker
npx.cmd wrangler d1 migrations apply mirro-db --local
```

### Testing realtime collaboration locally

1. Start both `npm.cmd run dev:worker` and `npm.cmd run dev:web` in separate terminals.
2. Open `http://localhost:5173/?board=demo-board` in a normal browser window and an incognito window.
3. Add, edit, drag, or delete sticky notes in either window and observe real-time updates and collaborator presence.
4. Click **Go Offline** in one window, create or edit notes, then click **Reconnect** to verify offline edits merge cleanly.
5. Refresh the page to verify IndexedDB and Durable Object SQLite persistence.

### Verification scripts

```powershell
npm.cmd run typecheck
npm.cmd run lint
npm.cmd run format:check
npm.cmd test
npm.cmd run build
```

## Environment variables

See [.env.example](./.env.example) for placeholder variable names (`ENVIRONMENT`, `ENABLE_EVAL_API`, `VITE_API_BASE_URL`, `AI_PROVIDER`, `AI_MODEL`, `GEMINI_API_KEY`). Never commit real API keys, tokens, or secrets. Local Worker secrets belong in `apps/worker/.dev.vars` (gitignored). When `GEMINI_API_KEY` is not configured, the AI facilitator runs in deterministic `stub` mode (`providerMode: "stub"`).

## Test accounts

Test login instructions and evaluation role tokens will be documented after the authentication and evaluation-session endpoint are implemented. Do not put real credentials in this section.

## AI usage log

AI tools may be used to plan, scaffold, review, and debug the project. The implementation owner is responsible for understanding, testing, and validating every shipped change. Specific tools and contributions will be recorded as work progresses.

## Challenge compatibility

The required evaluation routes and response shapes must be preserved exactly as specified in the challenge brief. In particular, evaluation-session creation and board-object list/create/update operations must use the same collaborative state as the live canvas.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the current architecture proposal and trade-offs.
