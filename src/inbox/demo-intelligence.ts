/**
 * Offline demo of the intelligence layers on fictional data (npm run demo:intelligence).
 * No Gmail, no model, no network, no database. Shows: briefing, commitments, timeline, related-context
 * retrieval with supersession, and an evidence check that blocks an invented figure in a draft.
 */
import { retrieveRelatedEmailContext } from '../context/related-context';
import { buildEvidenceSources, checkDraftEvidence } from '../drafts/evidence';
import type { NormalizedGmailMessage } from '../gmail/types';
import { buildDailyBriefing } from './attention';
import { buildThreadTimeline } from './timeline';
import { extractCommitments, openCommitments, type InboxMessage } from './commitments';

const NOW = new Date('2026-06-12T09:00:00Z');
const ME = 'me@hazel.example';
const msgs: InboxMessage[] = [
  { id: 'd1', threadId: 'T-venue', from: 'Priya Rao <priya@venue.example>', to: [ME], subject: 'Workshop venue quote', body: 'Hi, the price for the day is $1,200. Could you confirm by Friday?', receivedAt: '2026-06-08T10:00:00Z' },
  { id: 'd2', threadId: 'T-venue', from: `Me <${ME}>`, to: ['priya@venue.example'], subject: 'Re: Workshop venue quote', body: 'Thanks Priya. I will send the signed agreement on Thursday.', receivedAt: '2026-06-08T12:00:00Z', labels: ['SENT'] },
  { id: 'd3', threadId: 'T-venue', from: 'Priya Rao <priya@venue.example>', to: [ME], subject: 'Re: Workshop venue quote', body: 'Update: the new price is $1,450 for the day because of added AV support.', receivedAt: '2026-06-10T09:00:00Z' },
  { id: 'd4', threadId: 'T-news', from: 'Weekly Digest <news@digest.example>', to: [ME], subject: 'Your weekly digest', body: 'Ten links you may like. Unsubscribe any time.', receivedAt: '2026-06-11T06:00:00Z' },
];

const line = (s = ''): void => console.log(s);
line('=== Hazel intelligence demo (fictional data, offline, nothing is sent) ===');

const briefing = buildDailyBriefing(msgs, { now: NOW, selfAddresses: [ME] });
line(`\nBriefing: ${briefing.items.length} item(s). ${briefing.note}`);
for (const i of briefing.items) line(` - [${i.kind}] ${i.title}: ${i.why}\n     source: "${i.evidence[0]?.quote ?? ''}"`);

line('\nOpen commitments:');
for (const c of openCommitments(extractCommitments(msgs, { selfAddresses: [ME] }))) {
  line(` - ${c.ownerName} (${c.status}, ${c.confidence}): ${c.description}${c.dueText ? ` [date: ${c.dueText}]` : ''}`);
}

line('\nTimeline for T-venue:');
for (const e of buildThreadTimeline(msgs.filter((m) => m.threadId === 'T-venue'), { selfAddresses: [ME] })) line(` - ${e.kind}: ${e.text}`);

const asGmail = (m: InboxMessage): NormalizedGmailMessage => ({ ...m, source: 'gmail', to: m.to ?? [], cc: [], labels: m.labels ?? [], isUnread: false, attachments: [], headers: {}, bodyTruncated: false, bodyFormat: 'plain', normalizationWarnings: [] } as unknown as NormalizedGmailMessage);
const hits = retrieveRelatedEmailContext(asGmail(msgs[2]), msgs.filter((m) => m.id !== 'd3').map(asGmail));
line(`\nRelated context for the price update: ${hits.map((h) => `${h.messageId}${h.superseded ? ' (superseded)' : ''}`).join(', ') || 'none'}`);

const sources = buildEvidenceSources(msgs[2], msgs.slice(0, 2));
for (const [label, body] of [['grounded draft', 'Thanks Priya. We accept the $1,450 price for the day.'], ['invented figure', 'Thanks Priya. We accept the $1,100 price for the day.']] as const) {
  const r = checkDraftEvidence({ subject: 'Re: Workshop venue quote', body }, sources);
  line(`\nDraft check (${label}): ${r.blocking.length ? `BLOCKED - ${r.blocking[0]}` : 'passes evidence check (still needs human approval)'}`);
}
line('\nNothing above approves, sends or changes anything.');
