/** Shared read-only SQL helpers for the server. */
import type { SQLInputValue } from "node:sqlite";
import type { SortDir } from "@agent-lens/contracts";
import type { DB } from "./db.js";

/** Bound parameters, as `node:sqlite` wants them. Call sites pass `unknown` and cast through here. */
const bind = (params: unknown[]): SQLInputValue[] => params as SQLInputValue[];

/** Whether a table exists — the server opens the DB read-only, so a not-yet-ingested schema (e.g. no
 * workflow_results table) must degrade gracefully rather than throw. */
export function tableExists(db: DB, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(name);
}

/**
 * Typed `prepare(sql).all(...params)`. The caller names the row shape `T` once (a `@agent-lens/contracts`
 * row, a server-local derived shape from `rows.ts`, or an inline shape) and the cast lives here instead
 * of at every call site — so a column the query doesn't actually select is a compile error, not a silent
 * `undefined` at runtime. SQLite has no static knowledge of a query's columns, so the single cast
 * here is the unavoidable boundary; keep it the only one.
 */
export function queryAll<T>(db: DB, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...bind(params)) as unknown as T[];
}

/** Typed `prepare(sql).get(...params)` — returns the row or `undefined`. See {@link queryAll}. */
export function queryGet<T>(db: DB, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...bind(params)) as T | undefined;
}

/** `WHERE a AND b …` over the non-empty fragments, or "" when there are none. */
export function whereClause(parts: string[]): string {
  const live = parts.filter(Boolean);
  return live.length ? `WHERE ${live.join(" AND ")}` : "";
}

/** `?,?,?` — one bound placeholder per value, for an `IN (…)` list. */
export const placeholders = (values: readonly unknown[]): string => values.map(() => "?").join(",");

/**
 * Append an inclusive `from`/`to` date-range filter on `col` to a WHERE-clause accumulator. Both ends
 * compare the DATE part (`date(col) >= date(?)`) so a picked `to` day includes that whole day — a plain
 * `col <= '2026-07-14'` would drop everything after midnight. `col` is an internal column expression
 * (e.g. `s.started_at`), never user input. Mutates `clauses`/`params` in place.
 */
export function pushDateRange(clauses: string[], params: unknown[], col: string, from?: string, to?: string): void {
  // A full ISO timestamp (the CLI's `--since 24h`) compares exactly; stored timestamps are the same
  // `…T…Z` form, so a string comparison orders them. A bare date keeps the inclusive day compare.
  if (from) {
    clauses.push(isTimestamp(from) ? `${col} >= ?` : `date(${col}) >= date(?)`);
    params.push(from);
  }
  if (to) {
    clauses.push(isTimestamp(to) ? `${col} <= ?` : `date(${col}) <= date(?)`);
    params.push(to);
  }
}

const isTimestamp = (v: string): boolean => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v);

/**
 * The SQL twin of `canonicalModel` — strips a trailing `-YYYYMMDD` so a dated snapshot groups and
 * filters as its minor version (ADR-037). `col` is an internal column expression, never user input.
 *
 * `GLOB`, not `LIKE`: `_` is a LIKE wildcard and model ids contain them — the same trap `ratesCte`
 * documents. The pattern anchors the hyphen at `length - 9`, so a 7- or 9-digit tail is left alone.
 *
 * Per row this costs 10–20ms on a 1GB corpus, so apply it over a DISTINCT set where the query shape
 * allows (see `listModels`). Rewriting `by_model` that way was measured too, and gained nothing.
 */
export function canonModelSql(col: string): string {
  return `CASE WHEN ${col} GLOB '*-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]'
      THEN substr(${col}, 1, length(${col}) - 9) ELSE ${col} END`;
}

/** Whether the store has the `effort` columns (schema v22, ADR-045). All three arrived together. */
export function hasEffort(db: DB): boolean {
  return !!db.prepare("SELECT 1 FROM pragma_table_info('token_usage') WHERE name = 'effort'").get();
}

/** What a row with no recorded effort is called, in the filter and the UI. */
export const UNKNOWN_EFFORT = "unknown";

/** The subagent-meta LEFT JOIN, present only when the `session_meta` table exists (pre-ingest DBs). */
export function metaJoin(hasMeta: boolean): string {
  return hasMeta ? "LEFT JOIN session_meta sm ON sm.session_id = s.id" : "";
}

/** The subagent-meta column projection — real columns when `session_meta` exists, else NULL stand-ins
 *  so the row shape is stable regardless of whether the table has been ingested yet. Pairs with
 *  {@link metaJoin}; leads with a comma to append to a SELECT list. */
export function metaProjection(hasMeta: boolean): string {
  return hasMeta
    ? ", sm.agent_type, sm.agent_description, sm.spawn_depth"
    : ", NULL AS agent_type, NULL AS agent_description, NULL AS spawn_depth";
}

/**
 * The runtime allowlist for a request enum declared in `@agent-lens/contracts`. Taking a record keyed
 * by the union, rather than an array, makes the compiler check both directions: a value missing from
 * the record and a value the union does not have are each a type error.
 */
export function enumValues<U extends string>(all: Record<U, true>): readonly U[] {
  return Object.keys(all) as U[];
}

export type { SortDir };
/** The two sort directions a list endpoint accepts. */
export const SORT_DIRS = enumValues<SortDir>({ asc: true, desc: true });

/** `raw` when it is one of `values`, else undefined — parsing a query-string enum against its allowlist. */
export function pickEnum<T extends string>(values: readonly T[], raw: unknown): T | undefined {
  return values.find((v) => v === raw);
}

/**
 * Resolve a request's `sort`/`dir` into an `ORDER BY` fragment. SQLite can't parameterize an ORDER BY
 * expression, so it has to be interpolated — which makes this the one place a request value could
 * reach the SQL text. It can't: the expression is always a value from the caller's literal `columns`
 * map (an unknown key falls back to `fallback`, which must itself be a key of that map), and the
 * direction collapses to one of two literals. Route the interpolation through here, never build it
 * inline, and the invariant stays next to the string it protects.
 */
export function orderBy<K extends string>(columns: Record<K, string>, sort: string | undefined, fallback: K, dir?: string): string {
  // Object.hasOwn, not `in` / `map[key] ?? fallback`: both walk the prototype chain, so `?sort=toString`
  // resolves to Function.prototype.toString and its SOURCE TEXT lands in the query (a 500, not an
  // injection — but exactly what this helper exists to prevent).
  const col = sort !== undefined && Object.hasOwn(columns, sort) ? columns[sort as K] : columns[fallback];
  return `${col} ${dir === "asc" ? "ASC" : "DESC"}`;
}

/**
 * Resolve a request's `?limit=` into a row count within `[1, max]`.
 *
 * `Math.min(Number(q.limit) || 50, max)` looks equivalent and is not: it guards only the UPPER bound,
 * so `?limit=-1` yields -1, and SQLite reads a negative LIMIT as "no limit" — the page cap is gone and
 * the whole table comes back in one response. Non-integers are floored for the same reason `offset`
 * needs it (see {@link pageOffset}).
 */
export function pageLimit(raw: unknown, fallback: number, max: number): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 1) return Math.min(fallback, max);
  return Math.min(n, max);
}

/**
 * Resolve a request's `?offset=` into a non-negative integer.
 *
 * `Number(q.offset) || 0` passes a non-integer straight through — `?offset=1.5` is truthy, reaches
 * SQLite, and throws (a 500) because it will not bind a float to an integer parameter.
 */
export function pageOffset(raw: unknown): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Append `value` to the list stored at `key`, creating the list on first use. Group-by-key is the
 * shape half this module's loaders end in (findings by tool call, tool calls by event). */
export function pushGrouped<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
