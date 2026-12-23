-- Phase 6: Asynchronous AI facilitator jobs (Cloudflare D1)

CREATE TABLE IF NOT EXISTS ai_jobs (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  requested_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('cluster', 'diagram', 'summary')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed')),
  progress INTEGER NOT NULL DEFAULT 0,
  provider_mode TEXT NOT NULL,
  model_name TEXT NOT NULL,
  input_snapshot_hash TEXT NOT NULL,
  error_code TEXT,
  error_message TEXT,
  result_payload TEXT,
  applied_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ai_jobs_board_created ON ai_jobs(board_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_requester_created ON ai_jobs(requested_by, created_at DESC);
