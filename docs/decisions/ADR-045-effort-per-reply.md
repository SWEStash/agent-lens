# ADR-045 — The effort setting is stored per reply and filters like the model

- Status: Accepted
- Date: 2026-12-28
- Deciders: project owner
- Extends: [ADR-035](ADR-035-dashboard-model-filter.md) (filtering at each aggregate's own grain).
  Implements part of [ADR-039](ADR-039-otel-is-enrichment-not-source.md) option B

## Context

A session's cost and speed depend on the effort setting as much as on the model, and Agent Lens
could not tell two efforts apart. ADR-039 listed two transcript sources for it. Both were measured
over the whole archive (37,383 transcripts, 2026-12-28):

- **`effort` on assistant lines.** First seen in July 2026, on 84% of assistant lines in September
  and on 99.7% or more every month since October. Values seen: `low`, `medium`, `high`, `xhigh`.
- **`perTurnEffort`, beside it.** Equal to `effort` on all 391 k lines that carry both. About 750
  lines carry only this one.
- **`api-request` records.** They start in October, when `effort` was already on nearly every line.
  Their thinking config is `adaptive` on all 173 k records; only its `display`
  option varies.

Effort never varies within one response. It varies within a transcript in 5 files.

## Decision

1. **A nullable `effort` on `events`, `turns` and `token_usage`** (SCHEMA_VERSION 22), wherever
   `model` already is. The adapter reads `effort`, else `perTurnEffort`, from assistant lines and
   stores it verbatim. A turn takes the last effort recorded in it, as it does for the model.
2. **`api-request` is not ingested.** It adds nothing to the above. The thinking setting is not
   stored either, because one value tells no two turns apart.
3. **The dashboard filters by effort under ADR-035's rules**: each aggregate at its own grain,
   session counts by sessions that match, no parameter when everything is ticked, and the same two
   opt-outs. With a model also selected, both must hold on the same row, so "opus at low" excludes a
   session that used opus at high and haiku at low.
4. **Missing effort is `unknown`, and can be selected.** ADR-035 drops rows with no model. Rows with
   no effort are most of the history before August 2026, so they are a population worth asking for,
   and dropping them silently would look like missing data.

## Consequences

- Upgrading needs `ingest --full`. Until then a newer server reads the old store, treats every
  effort as unknown, and hides the filter.
- `idx_events_uuid_cover` is replaced by `idx_events_uuid_attrs`, which adds `effort`, so the tool
  aggregates still never read an `events` row (`query-plans.test.ts`).
- `unknown` also holds turns that no model answered. The transcript view shows no effort for those.
- Comparing efforts compares different work. Effort is an observable here, not an efficiency
  measure ([ADR-036](ADR-036-dashboard-audit-endpoint.md)).
