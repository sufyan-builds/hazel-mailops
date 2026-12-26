/**
 * Append-only, account-isolated store for human corrections.
 *
 * A correction is evidence for a person to review later; it is NEVER turned into a global rule or fed to a model
 * automatically. Records cannot be edited or deleted (SQLite triggers abort UPDATE and DELETE), values are
 * redacted and bounded before storage, and every record names the human who made it.
 *
 * How feedback is meant to help (all manual, reviewed):
 *  - repeated `classification` / `followup_recommendation` corrections point at a rule to change,
 *  - `missing_context` points at a retrieval failure worth turning into a synthetic evaluation scenario,
 *  - `commitment_owner` / `extracted_date` corrections are applied as a visible overlay for that item only.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { Commitment } from '../inbox/commitments';
import { isValidHumanActor } from '../drafts/validation';
import { DEFAULT_ACCOUNT_KEY } from './mailbox-snapshot-store';
import { redactSensitiveText } from './redact';
import type { SqliteMailOpsStore } from './sqlite-store';

export const FEEDBACK_KINDS = [
  'classification',
  'extracted_date',
  'commitment_owner',
  'missing_context',
  'draft_quality',
  'followup_recommendation',
] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export interface FeedbackRecord {
  feedbackId: string;
  accountKey: string;
  kind: FeedbackKind;
  /** Message, commitment or draft id the correction is about. */
  targetId: string;
  original: string | null;
  corrected: string;
  note: string | null;
  actor: string;
  createdAt: string;
}

export class FeedbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedbackError';
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS user_feedback (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  feedback_id  TEXT NOT NULL UNIQUE,
  account_key  TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN (${FEEDBACK_KINDS.map((k) => `'${k}'`).join(', ')})),
  target_id    TEXT NOT NULL,
  original     TEXT,
  corrected    TEXT NOT NULL,
  note         TEXT,
  actor        TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_feedback_account_kind ON user_feedback (account_key, kind, seq DESC);
CREATE TRIGGER IF NOT EXISTS user_feedback_no_update BEFORE UPDATE ON user_feedback
BEGIN SELECT RAISE(ABORT, 'feedback is append-only'); END;
CREATE TRIGGER IF NOT EXISTS user_feedback_no_delete BEFORE DELETE ON user_feedback
BEGIN SELECT RAISE(ABORT, 'feedback is append-only'); END;
`;

type Row = Record<string, SQLOutputValue>;
const toRecord = (r: Row): FeedbackRecord => ({
  feedbackId: String(r.feedback_id),
  accountKey: String(r.account_key),
  kind: String(r.kind) as FeedbackKind,
  targetId: String(r.target_id),
  original: r.original == null ? null : String(r.original),
  corrected: String(r.corrected),
  note: r.note == null ? null : String(r.note),
  actor: String(r.actor),
  createdAt: String(r.created_at),
});

export class SqliteFeedbackStore {
  private readonly db: DatabaseSync;

  constructor(store: SqliteMailOpsStore) {
    this.db = store.getDatabaseConnection();
    this.db.exec(SCHEMA);
  }

  record(
    input: { kind: FeedbackKind; targetId: string; original?: string | null; corrected: string; note?: string | null; actor: string },
    accountKey = DEFAULT_ACCOUNT_KEY,
    now: Date = new Date(),
  ): FeedbackRecord {
    if (!(FEEDBACK_KINDS as readonly string[]).includes(input.kind)) throw new FeedbackError(`Unknown feedback kind "${String(input.kind).slice(0, 40)}".`);
    if (!isValidHumanActor(input.actor)) throw new FeedbackError('Feedback must name a human actor.');
    if (!/^[A-Za-z0-9._:#-]{1,160}$/.test(input.targetId)) throw new FeedbackError('Invalid feedback target id.');
    const corrected = redactSensitiveText(input.corrected ?? '', 300);
    if (corrected.length === 0) throw new FeedbackError('A correction needs a corrected value.');
    const rec: FeedbackRecord = {
      feedbackId: randomUUID(),
      accountKey,
      kind: input.kind,
      targetId: input.targetId,
      original: input.original == null ? null : redactSensitiveText(input.original, 300),
      corrected,
      note: input.note ? redactSensitiveText(input.note, 400) : null,
      actor: input.actor.trim(),
      createdAt: now.toISOString(),
    };
    this.db
      .prepare('INSERT INTO user_feedback (feedback_id, account_key, kind, target_id, original, corrected, note, actor, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(rec.feedbackId, rec.accountKey, rec.kind, rec.targetId, rec.original, rec.corrected, rec.note, rec.actor, rec.createdAt);
    return rec;
  }

  list(opts: { kind?: FeedbackKind; accountKey?: string; limit?: number } = {}): FeedbackRecord[] {
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 200), 1), 1000);
    const account = opts.accountKey ?? DEFAULT_ACCOUNT_KEY;
    const rows = opts.kind
      ? this.db.prepare('SELECT * FROM user_feedback WHERE account_key = ? AND kind = ? ORDER BY seq DESC LIMIT ?').all(account, opts.kind, limit)
      : this.db.prepare('SELECT * FROM user_feedback WHERE account_key = ? ORDER BY seq DESC LIMIT ?').all(account, limit);
    return (rows as Row[]).map(toRecord);
  }
}

/** Applies human corrections to extracted commitments as a visible overlay. The latest correction per item wins. */
/**
 * Layers human corrections over extracted commitments. Pure: it never edits a stored feedback record, never deletes
 * or completes anything, and only accepts well-formed values (owner "user"/"other", a real ISO date). The original
 * extraction travels with the result so every view can show both. A correction is an unverified statement by a named
 * person: it changes what is displayed and is labelled as such, but it is never treated as evidence from the mailbox.
 */
export function applyCommitmentCorrections(commitments: ReadonlyArray<Commitment>, feedback: ReadonlyArray<FeedbackRecord>): Commitment[] {
  const latest = new Map<string, FeedbackRecord>();
  for (const f of [...feedback].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.feedbackId.localeCompare(b.feedbackId))) {
    if (f.kind === 'commitment_owner' || f.kind === 'extracted_date') latest.set(`${f.kind}|${f.targetId}`, f);
  }
  const validIsoDate = (v: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
  return commitments.map((c) => {
    const ownerFb = latest.get(`commitment_owner|${c.id}`);
    const dueFb = latest.get(`extracted_date|${c.id}`);
    const ownerOk = ownerFb !== undefined && (ownerFb.corrected === 'user' || ownerFb.corrected === 'other');
    const dueOk = dueFb !== undefined && validIsoDate(dueFb.corrected);
    if (!ownerOk && !dueOk) return c;
    const next: Commitment = { ...c, correctedByHuman: true };
    const fields: Array<'owner' | 'dueDate'> = [];
    const used: FeedbackRecord[] = [];
    if (ownerOk) {
      next.owner = ownerFb!.corrected as 'user' | 'other';
      next.ownerName = next.owner === 'user' ? 'You' : c.owner === 'other' ? c.ownerName : 'Other party';
      fields.push('owner');
      used.push(ownerFb!);
    }
    if (dueOk) {
      next.dueDate = dueFb!.corrected;
      next.dueText = dueFb!.corrected;
      next.dueBasis = 'explicit_date';
      fields.push('dueDate');
      used.push(dueFb!);
    }
    const newest = used.reduce((x, y) => (x.createdAt >= y.createdAt ? x : y));
    next.correction = {
      feedbackIds: used.map((u) => u.feedbackId),
      actor: newest.actor,
      at: newest.createdAt,
      fields,
      original: { owner: c.owner, ownerName: c.ownerName, dueText: c.dueText, dueDate: c.dueDate },
    };
    return next;
  });
}

export interface FeedbackSuggestion {
  kind: FeedbackKind;
  count: number;
  suggestion: string;
}

/** Plain-language pointers for a developer. Nothing here is applied automatically. */
export function summarizeFeedback(feedback: ReadonlyArray<FeedbackRecord>): FeedbackSuggestion[] {
  const counts = new Map<FeedbackKind, number>();
  for (const f of feedback) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  const advice: Record<FeedbackKind, string> = {
    classification: 'Review the triage rules these corrections point at; add a rule only after reading the examples.',
    extracted_date: 'Check the date patterns in src/facts/fact-extractor.ts for the phrasings that were missed.',
    commitment_owner: 'Check how sender versus addressee is decided in src/inbox/commitments.ts.',
    missing_context: 'Turn these into synthetic scenarios in src/eval/retrieval-dataset.ts (never paste real email text).',
    draft_quality: 'Review the drafting prompt and the evidence rules; add a case to src/eval/draft-quality-eval.ts.',
    followup_recommendation: 'Review the follow-up rules in src/inbox/attention.ts, especially anything that raised false urgency.',
  };
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([kind, count]) => ({ kind, count, suggestion: `${advice[kind]} Nothing is applied automatically.` }));
}
