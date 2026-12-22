import { useEffect, useState } from 'react';
import { HealthResponseSchema, type HealthResponse } from '@mirro/shared';

type HealthState =
  | { status: 'loading' }
  | { status: 'ok'; data: HealthResponse }
  | { status: 'error'; message: string };

export function App() {
  const [health, setHealth] = useState<HealthState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;

    async function checkHealth() {
      try {
        const response = await fetch('/api/health');
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const json: unknown = await response.json();
        const parsed = HealthResponseSchema.parse(json);
        if (!cancelled) {
          setHealth({ status: 'ok', data: parsed });
        }
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : 'Unknown error';
          setHealth({ status: 'error', message });
        }
      }
    }

    void checkHealth();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="shell">
      <header className="header">
        <h1>Mirro</h1>
        <p className="subtitle">Phase 0 — Repository &amp; Environment Foundation</p>
      </header>

      <section className="card" aria-live="polite">
        <h2>Worker Health Check</h2>
        {health.status === 'loading' && <p>Checking backend health at /api/health...</p>}
        {health.status === 'ok' && (
          <dl className="status-list">
            <div>
              <dt>Status</dt>
              <dd className="badge-ok">Connected</dd>
            </div>
            <div>
              <dt>Service</dt>
              <dd>{health.data.service}</dd>
            </div>
            <div>
              <dt>Environment</dt>
              <dd>{health.data.environment}</dd>
            </div>
            <div>
              <dt>Timestamp</dt>
              <dd>{health.data.timestamp}</dd>
            </div>
          </dl>
        )}
        {health.status === 'error' && (
          <p className="badge-error">
            Worker unreachable ({health.message}). Start the worker with{' '}
            <code>npm.cmd run dev:worker</code>.
          </p>
        )}
      </section>
    </main>
  );
}
