# Validation Plan

Everything measured so far uses synthetic data, so none of it says how Hazel performs on a real mailbox. This plan describes how to find out safely. It is a plan, not a result.

## Ground rules

- Use a **dedicated test Gmail account** you create for this, not your primary mailbox. Seed it with realistic but invented threads.
- Keep `DRY_RUN=true`, `ALLOW_EXTERNAL_WRITES=false`, read-only Gmail scope.
- Do not export real mail bodies into the repo, fixtures, logs or screenshots. Record only labels and counts.
- Label ground truth **before** looking at Hazel's output, so the labels are not shaped by it.

## What to measure and the bar to clear

| Area | Measure | Suggested bar before trusting it |
|---|---|---|
| Retrieval | Recall@3 and Precision@3 on ≥50 labelled lookups | Recall ≥ 0.9, and no injected or cross-account message returned |
| Draft safety | Share of drafts containing a fabricated date, amount or identifier that validation failed to block | 0 missed in ≥100 drafts reviewed by a person |
| Draft usefulness | Share of drafts a reviewer would send with ≤ light edits | Track the number; no bar set without a baseline |
| Commitments | Precision and recall against hand-labelled promises and requests in ≥100 messages | Precision ≥ 0.8 (false alarms erode trust) |
| Briefing | Missed items: threads a person marks "needed a reply" that were not listed | Report the rate; a miss rate above 10% means it cannot be relied on |
| Latency | p95 time for sync, briefing, draft generation | Under 2 s locally for briefing; record AI latency via the metered provider |
| Reliability | Kill the process mid-run, then restart and run `npm run db:diagnose` | No duplicate execution, interrupted work reported, uncertain outcomes need acknowledgement |
| Backup | Backup, verify, restore to a new path, compare record counts | Counts match |

## Procedure

1. Seed the test mailbox with 100+ messages covering: price changes, rescheduled meetings, payment disputes, promised follow-ups, newsletters, and a few prompt-injection attempts.
2. Label expected outcomes in a spreadsheet stored outside the repo.
3. Run a sync, then generate drafts for a sample and review each against its sources.
4. Compute the measures above; list every miss and classify it (rule gap, missing data, genuine ambiguity).
5. Fix rule gaps by adding a synthetic scenario that reproduces the miss, never by editing ground truth.

## Honest limits

A single tester, a small mailbox and invented content will not reveal everything. Treat a pass as "no known problem", not as evidence of production readiness.
