/**
 * Local micro-benchmarks on SYNTHETIC data only. Reports measurements; asserts nothing.
 * Numbers depend on the machine, so they are for before/after comparison on the same host, not for claims.
 */
import { retrieveRelatedEmailContext } from '../context/related-context';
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
for (const n of [100, 500, 2000]) {
  const corpus = synth(n);
  time(`retrieval over ${n} messages`, n >= 2000 ? 5 : 15, () => retrieveRelatedEmailContext(corpus[n - 1], corpus));
}
const store = new SqliteMailOpsStore(':memory:');
time('audit append x200 (in-memory sqlite)', 5, () => {
  for (let i = 0; i < 200; i++) store.appendAuditEvent({ idempotencyKey: null, runId: 'bench', emailId: 'bench', attempt: 1, eventType: 'feedback_recorded', details: { i } });
});
store.close();
console.log(`heapUsed ${(process.memoryUsage().heapUsed / 1048576).toFixed(1)} MB`);
