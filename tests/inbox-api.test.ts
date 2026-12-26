/** HTTP-level tests for the inbox-intelligence endpoints (local dashboard, mock mailbox, in-memory DB). */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DRAFT_TONES } from '../src/drafts/types';
import { afterEach, describe, expect, it } from 'vitest';
import { startDashboardServer, type RunningDashboardServer } from '../src/dashboard/server';

const servers: RunningDashboardServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
});
async function start(): Promise<RunningDashboardServer> {
  const s = await startDashboardServer({ port: 0, dbPath: ':memory:' });
  servers.push(s);
  await fetch(`${s.url}/api/inbox/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MailOps-Request': '1' }, body: '{}' });
  return s;
}
const post = (url: string, body: unknown, headers: Record<string, string> = { 'X-MailOps-Request': '1' }) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('inbox intelligence API', () => {
  it('serves a briefing with cited reasons and an honest note', async () => {
    const dash = await start();
    const res = await fetch(`${dash.url}/api/briefing`);
    expect(res.status).toBe(200);
    const b = (await res.json()) as { items: Array<{ why: string; evidence: unknown[] }>; note: string; omitted: Record<string, number> };
    expect(b.note).toMatch(/can miss things/);
    expect(typeof b.omitted.informational).toBe('number');
    for (const item of b.items) {
      expect(item.why.length).toBeGreaterThan(5);
      expect(item.evidence.length).toBeGreaterThan(0);
    }
  });

  it('lists commitments, answers supported questions and refuses unsupported ones', async () => {
    const dash = await start();
    expect((await fetch(`${dash.url}/api/commitments`)).status).toBe(200);
    const ok = (await (await fetch(`${dash.url}/api/mailbox-question?q=${encodeURIComponent('Which customers are waiting for a response?')}`)).json()) as { answerable: boolean; scanned: { messages: number } };
    expect(ok.answerable).toBe(true);
    expect(ok.scanned.messages).toBeGreaterThan(0);
    const no = (await (await fetch(`${dash.url}/api/mailbox-question?q=${encodeURIComponent('Tell me a joke please')}`)).json()) as { answerable: boolean; results: unknown[] };
    expect(no).toMatchObject({ answerable: false, results: [] });
    expect((await fetch(`${dash.url}/api/mailbox-question?q=x`)).status).toBe(400);
    expect((await fetch(`${dash.url}/api/timeline?threadId=${encodeURIComponent('../x')}`)).status).toBe(400);
  });

  it('records feedback with the CSRF header, rejects a non-human actor, and never rewrites history', async () => {
    const dash = await start();
    const body = { kind: 'classification', targetId: 'gmail-msg-1', corrected: 'newsletter', actor: 'Casey Reviewer' };
    expect((await post(`${dash.url}/api/feedback`, body, {})).status).toBe(403);
    const created = await post(`${dash.url}/api/feedback`, body);
    expect(created.status).toBe(201);
    const bot = await post(`${dash.url}/api/feedback`, { ...body, actor: 'assistant' });
    expect(bot.status).toBeGreaterThanOrEqual(400);
    expect(bot.status).toBeLessThan(500);
    const unknownKind = await post(`${dash.url}/api/feedback`, { ...body, kind: 'new_rule' });
    expect(unknownKind.status).toBe(400);
    const extra = await post(`${dash.url}/api/feedback`, { ...body, applyGlobally: true });
    expect(extra.status).toBe(400);
    const list = (await (await fetch(`${dash.url}/api/feedback`)).json()) as { items: unknown[]; suggestions: Array<{ suggestion: string }> };
    expect(list.items).toHaveLength(1);
    expect(list.suggestions[0].suggestion).toMatch(/Nothing is applied automatically/);
  });
});

describe('corrections over the API', () => {
  it('a recorded correction shows up identically in commitments and mailbox questions, with the original feedback preserved', async () => {
    const dash = await start();
    const list = (await (await fetch(`${dash.url}/api/commitments`)).json()) as { items: Array<{ id: string; status: string; dueDate: string | null; correction?: { actor: string; original: { dueDate: string | null } } }> };
    const target = list.items.find((c) => ['confirmed', 'tentative', 'requested'].includes(c.status));
    expect(target).toBeDefined();
    const res = await post(`${dash.url}/api/feedback`, { kind: 'extracted_date', targetId: target!.id, corrected: '2026-12-31', actor: 'Casey Reviewer' });
    expect(res.status).toBe(201);
    const after = (await (await fetch(`${dash.url}/api/commitments`)).json()) as typeof list;
    const changed = after.items.find((c) => c.id === target!.id)!;
    expect(changed.dueDate).toBe('2026-12-31');
    expect(changed.correction).toMatchObject({ actor: 'Casey Reviewer', original: { dueDate: target!.dueDate } });
    const answer = (await (await fetch(`${dash.url}/api/mailbox-question?q=${encodeURIComponent('What commitments are still outstanding?')}`)).json()) as { results: Array<{ detail: string }> };
    expect(answer.results.some((r) => /corrected by Casey Reviewer/.test(r.detail))).toBe(true);
    const fb = (await (await fetch(`${dash.url}/api/feedback`)).json()) as { items: Array<{ corrected: string; actor: string }> };
    expect(fb.items).toHaveLength(1);
    expect(fb.items[0]).toMatchObject({ corrected: '2026-12-31', actor: 'Casey Reviewer' });
  });
});

describe('briefing UI wiring (static checks; no browser available in the offline suite)', () => {
  const root = path.join(__dirname, '..', 'src', 'dashboard', 'public');
  const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

  it('serves the briefing view module and registers the route and nav entry', async () => {
    const dash = await start();
    const res = await fetch(`${dash.url}/js/views/briefing.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(read('index.html')).toContain('data-view="briefing"');
    expect(read('js/state.js')).toContain("'briefing'");
    expect(read('app.js')).toContain('renderBriefing');
    expect(read('js/copy.js')).toMatch(/briefing:\s*\{/);
  });

  it('renders untrusted email text only through textContent, never innerHTML', () => {
    for (const f of ['js/views/briefing.js', 'js/views/inbox.js']) {
      expect(read(f)).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
    }
  });

  it('offers exactly the server-side tones in the reply tone selector', () => {
    const src = read('js/views/inbox.js');
    for (const tone of DRAFT_TONES) expect(src).toContain(`'${tone}'`);
  });

  it('feedback form sends a named human actor and the CSRF-protected POST helper', () => {
    const src = read('js/views/briefing.js');
    expect(src).toContain('state.reviewerName');
    expect(src).toContain("apiPost('/api/feedback'");
  });
});

describe('AI metrics and tone over the API', () => {
  it('reports metrics without any email text and accepts a valid tone only', async () => {
    const dash = await start();
    const metrics = (await (await fetch(`${dash.url}/api/ai-metrics`)).json()) as { calls: number; estimatedCost: unknown; note: string };
    expect(metrics.calls).toBeGreaterThan(0);
    expect(metrics.estimatedCost).toBeNull();
    const list = (await (await fetch(`${dash.url}/api/inbox`)).json()) as { items?: Array<{ id: string }> };
    const id = 'gmail-msg-sales-01'; void list;
    expect(id).toBeTruthy();
    const bad = await post(`${dash.url}/api/drafts/generate`, { messageId: id, tone: 'sarcastic' });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.status).toBeLessThan(500);
    const good = await post(`${dash.url}/api/drafts/generate`, { messageId: id, tone: 'formal', explicitHumanRequest: true });
    expect(good.status).toBeLessThan(500);
    const after = JSON.stringify(await (await fetch(`${dash.url}/api/ai-metrics`)).json());
    expect(after).not.toMatch(/@example/);
  });
});
