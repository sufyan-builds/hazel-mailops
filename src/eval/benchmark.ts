/**
 * Local micro-benchmarks on SYNTHETIC data only. Reports measurements; asserts nothing.
 * Numbers depend on the machine, so they are for before/after comparison on the same host, not for claims.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { retrieveRelatedEmailContext } from '../context/related-context';
import { startDashboardServer } from '../dashboard/server';
import { buildEvidenceSources, checkDraftEvidence } from '../drafts/evidence';
import { SqliteMailOpsStore } from '../persistence/sqlite-store';
import type { NormalizedGmailMessage } from '../gmail/types';

const TOPICS = ['invoice', 'delivery', 'contract', 'meeting', 'refund', 'shipment', 'quote', 'renewal'];
function synth(n: number): NormalizedGmailMessage[] {
  const out: NormalizedGmailMessage[] = [];
  for (let i = 0; i < n; i++) {
    const t = TOPICS[i % TOPICS.length];
    out.push({
      id: `m${i}`, threadId: `t${Math.floor(i / 3)}`, from: `sender${i % 40}@example.test`,
      to: ['me@example.test'], subject: `${t} follow-up ${i}`,
      body: `Regarding ${t} number INV-${1000 + i}. Please confirm the amount of $${100 + (i % 50)} and the date of March ${1 + (i % 28)}. `.repeat(8),
      receivedAt: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000).toISOString(),
    } as unknown as NormalizedGmailMessage);
  }
  return out;
}
function time(label: string, runs: number, fn: () => void): void {
  fn();
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) { const s = performance.now(); fn(); samples.push(performance.now() - s); }
  samples.sort((a, b) => a - b);
  console.log(`${label.padEnd(44)} median ${samples[Math.floor(samples.length / 2)].toFixed(2)} ms  max ${samples[samples.length - 1].toFixed(2)} ms  (${runs} runs)`);
}
console.log(`Node ${process.version}, synthetic data only`);
for (const n of [100, 500, 2000, 10000]) {
  const corpus = synth(n);
  time(`retrieval over ${n} messages`, n >= 2000 ? 3 : 15, () => retrieveRelatedEmailContext(corpus[n - 1], corpus));
}
const store = new SqliteMailOpsStore(':memory:');
time('audit append x200 (in-memory sqlite)', 5, () => {
  for (let i = 0; i < 200; i++) store.appendAuditEvent({ idempotencyKey: null, runId: 'bench', emailId: 'bench', attempt: 1, eventType: 'feedback_recorded', details: { i } });
});
store.close();

// File-backed WAL database: the realistic case (each append is its own transaction with synchronous=NORMAL).
const benchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailops-bench-'));
const fileStore = new SqliteMailOpsStore(path.join(benchDir, 'bench.sqlite'));
time('audit append x200 (file-backed WAL sqlite)', 5, () => {
  for (let i = 0; i < 200; i++) fileStore.appendAuditEvent({ idempotencyKey: null, runId: 'bench', emailId: 'bench', attempt: 1, eventType: 'feedback_recorded', details: { i } });
});
time('audit list (file-backed, limit 500)', 20, () => { fileStore.listAuditEvents({ limit: 500, order: 'desc' }); });
fileStore.close();

// Draft evidence validation (deterministic, no model call) against a 200-message history.
{
  const history = synth(200);
  const incoming = history[199];
  const sources = buildEvidenceSources(incoming, history.slice(0, 199).map((h) => ({ id: h.id, threadId: h.threadId, from: h.from, subject: h.subject, body: h.body, receivedAt: h.receivedAt })));
  time('draft evidence check (200 history messages)', 20, () => {
    checkDraftEvidence({ subject: 'Re: x', body: 'Hello,\n\nPlease note invoice INV-1010 for $110 on March 3.\n\nBest regards' }, sources);
  });
}

async function dashboardBench(): Promise<void> {
  const dash = await startDashboardServer({ port: 0, dbPath: ':memory:' });
  try {
    const headers = { 'Content-Type': 'application/json', 'X-MailOps-Request': '1' };
    await fetch(`${dash.url}/api/inbox/sync`, { method: 'POST', headers, body: '{}' });
    for (const route of ['/api/overview', '/api/inbox', '/api/briefing', '/api/commitments', '/api/followups', '/api/ai-metrics', '/api/mailbox-question?q=what%20is%20the%20invoice%20total']) {
      const samples: number[] = [];
      await fetch(`${dash.url}${route}`);
      for (let i = 0; i < 15; i++) {
        const t = performance.now();
        const r = await fetch(`${dash.url}${route}`);
        await r.arrayBuffer();
        samples.push(performance.now() - t);
      }
      samples.sort((a, b) => a - b);
      console.log(`${('GET ' + route.split('?')[0]).padEnd(44)} median ${samples[7].toFixed(2)} ms  max ${samples[14].toFixed(2)} ms  (15 runs, mock data)`);
    }
  } finally {
    await dash.close();
  }
}

dashboardBench()
  .catch((e) => console.log('dashboard bench failed:', e instanceof Error ? e.message : e))
  .finally(() => {
    fs.rmSync(benchDir, { recursive: true, force: true });
    const mu = process.memoryUsage();
    console.log(`heapUsed ${(mu.heapUsed / 1048576).toFixed(1)} MB, rss ${(mu.rss / 1048576).toFixed(1)} MB`);
  });
