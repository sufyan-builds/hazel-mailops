/**
 * Local-first retrieval failure review workflow.
 *
 * A "candidate" is a small JSON file describing ONE retrieval failure, using message ids, ranks and
 * scores only. It never holds email bodies. Candidates live in `.data/eval-candidates/` (git-ignored)
 * until a developer reviews them; accepted ones are then turned into a synthetic scenario in
 * `retrieval-dataset.ts` (the only thing that is committed).
 *
 * Lifecycle: new -> accepted | rejected -> promoted
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { RETRIEVAL_FAILURE_CATEGORIES, type RetrievalFailureCategory } from './retrieval-dataset';
import type { ScenarioResult } from './retrieval-eval';

export const DEFAULT_CANDIDATE_DIR = path.join('.data', 'eval-candidates');

const SAFE_ID = /^[A-Za-z0-9_.-]{1,80}$/;
const EMAIL_LIKE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

function onlySyntheticAddresses(text: string): boolean {
  for (const mt of text.matchAll(EMAIL_LIKE)) {
    const domain = mt[1].toLowerCase();
    if (!(domain.endsWith('.example') || domain === 'example.com' || domain.endsWith('.invalid') || domain.endsWith('.test'))) {
      return false;
    }
  }
  return true;
}

const safeText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine(onlySyntheticAddresses, 'contains a non-synthetic email address; redact it before recording');

export const CandidateSchema = z
  .object({
    candidateId: z.string().regex(SAFE_ID),
    createdAt: z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'invalid timestamp'),
    scenarioId: z.string().regex(SAFE_ID),
    /** A synthetic or redacted description of the query, never a raw email body. */
    query: safeText(300),
    expectedRelevantMessageIds: z.array(z.string().regex(SAFE_ID)),
    retrieved: z
      .array(z.object({ messageId: z.string().regex(SAFE_ID), rank: z.number().int().min(1), score: z.number().finite() }))
      .max(50),
    failureCategory: z.enum(RETRIEVAL_FAILURE_CATEGORIES),
    expectedBehavior: safeText(400),
    actualBehavior: safeText(400),
    status: z.enum(['new', 'accepted', 'rejected', 'promoted']),
    /** Required once the candidate is accepted, rejected or promoted. */
    reviewReason: safeText(400).optional(),
    reviewedAt: z.string().optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.status !== 'new' && !c.reviewReason) {
      ctx.addIssue({ code: 'custom', message: 'reviewReason is required once a candidate is reviewed', path: ['reviewReason'] });
    }
    const ranks = c.retrieved.map((r) => r.rank);
    if (new Set(ranks).size !== ranks.length) {
      ctx.addIssue({ code: 'custom', message: 'duplicate ranks', path: ['retrieved'] });
    }
  });

export type RetrievalFailureCandidate = z.infer<typeof CandidateSchema>;

function dirOf(dir?: string): string {
  return dir ?? DEFAULT_CANDIDATE_DIR;
}

function fileOf(dir: string, id: string): string {
  if (!SAFE_ID.test(id)) throw new Error(`Unsafe candidate id: ${id}`);
  return path.join(dir, `${id}.json`);
}

/** Builds a `new` candidate from a scored scenario that did not meet its criteria. */
export function candidateFromResult(
  result: ScenarioResult,
  info: { query: string; expectedRelevantMessageIds: string[]; category?: RetrievalFailureCategory; now?: Date },
): RetrievalFailureCandidate {
  const category: RetrievalFailureCategory =
    info.category ?? result.observedFailureCategories[0] ?? 'relevant_message_missed';
  const stamp = (info.now ?? new Date()).toISOString();
  return CandidateSchema.parse({
    candidateId: `${result.id}-${category}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 80),
    createdAt: stamp,
    scenarioId: result.id,
    query: info.query,
    expectedRelevantMessageIds: info.expectedRelevantMessageIds,
    retrieved: result.retrieved.map((h) => ({ messageId: h.messageId, rank: h.rank, score: h.score })),
    failureCategory: category,
    expectedBehavior: `Relevant message(s) ${info.expectedRelevantMessageIds.join(', ') || '(none; abstain)'} ranked within the top ${result.k}.`,
    actualBehavior: result.failures.join('; ').slice(0, 400) || 'criteria not met',
    status: 'new',
  });
}

export function recordCandidate(candidate: RetrievalFailureCandidate, dir?: string): string {
  const parsed = CandidateSchema.parse(candidate);
  const d = dirOf(dir);
  fs.mkdirSync(d, { recursive: true });
  const file = fileOf(d, parsed.candidateId);
  if (fs.existsSync(file)) throw new Error(`Candidate ${parsed.candidateId} already exists; review or remove it first.`);
  fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  return file;
}

export function listCandidates(dir?: string, status?: RetrievalFailureCandidate['status']): RetrievalFailureCandidate[] {
  const d = dirOf(dir);
  if (!fs.existsSync(d)) return [];
  return fs
    .readdirSync(d)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => CandidateSchema.parse(JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'))))
    .filter((c) => !status || c.status === status);
}

export function reviewCandidate(
  candidateId: string,
  decision: { status: 'accepted' | 'rejected' | 'promoted'; reason: string },
  dir?: string,
  now: Date = new Date(),
): RetrievalFailureCandidate {
  const d = dirOf(dir);
  const file = fileOf(d, candidateId);
  if (!fs.existsSync(file)) throw new Error(`No such candidate: ${candidateId}`);
  const current = CandidateSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (decision.status === 'promoted' && current.status !== 'accepted') {
    throw new Error('Only an accepted candidate can be promoted.');
  }
  if (current.status === 'promoted' || current.status === 'rejected') {
    throw new Error(`Candidate ${candidateId} is already ${current.status}.`);
  }
  const updated = CandidateSchema.parse({
    ...current,
    status: decision.status,
    reviewReason: decision.reason,
    reviewedAt: now.toISOString(),
  });
  fs.writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  return updated;
}
