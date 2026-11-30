import { Fragment, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { type Project, type SessionSort, type SessionSummary, type Source } from "./api";
import { useFetch, useLookup } from "./useFetch";
import { useQueryState } from "./useQueryState";
import { ErrorAlert, Loading } from "./AsyncBoundary";
import { useDetailsAutoClose } from "./useOutsideClick";
import { MultiSelect } from "./MultiSelect";
import { DERIVED_TITLE_TIP, costTitle, fmtCost, fmtDate, fmtDuration, fmtTokens, projectLabel, shortId, shortModel, tokenSplitTitle } from "./format";
import { SearchBox, SourceSelect, ProjectSelect } from "./ListFilters";
import { WorktreeChip } from "./WorktreeChip";
import { Pager } from "./Pager";
import { SortHeader, urlSort, type SortDir } from "./sort";
import { loadPrefLocal, fetchPref, savePref } from "./prefs";

/** A sessions-table column. `toggleable` columns can be hidden via the "Columns" customizer and their
 * visibility persists in localStorage; non-toggleable ones (Session) always render. `sortKey` (when
 * set) makes the header a server-side sort control. Defined once, module-level, so the registry is the
 * single source of truth for both the header row and the body cells (they can't drift out of sync). */
interface ColumnDef {
  id: string;
  label: string;
  toggleable: boolean;
  defaultVisible: boolean;
  sortKey?: SessionSort;
  sortDefaultDir?: SortDir;
  thClassName?: string;
  /** `q` is the list's active search term, so a cell can hand it on to the page it links to. */
  cell: (s: SessionSummary, q: string) => React.ReactNode;
}

const COLUMNS: ColumnDef[] = [
  {
    id: "session",
    label: "Session",
    toggleable: false,
    defaultVisible: true,
    sortKey: "title",
    sortDefaultDir: "asc",
    // Carry the list's search term into the session, where find-in-session picks it up from `?q=` and
    // points at the matches inside. The two matchers differ (FTS tokens here, literal substring there),
    // so a row that matched on its title or project can legitimately show no in-session matches.
    cell: (s, q) => (
      <td>
        <Link
          to={`/session/${s.id}${q ? `?q=${encodeURIComponent(q)}` : ""}`}
          className={"title" + (s.title_derived ? " title-derived" : "")}
          data-tip={s.title_derived ? DERIVED_TITLE_TIP : undefined}
        >
          {s.title || <span className="muted">{shortId(s.id)}</span>}
        </Link>
        <div className="sub">
          {s.is_sidechain ? <span className="tag subagent">subagent</span> : null}
          {s.worktree ? <WorktreeChip name={s.worktree} /> : null}
          {(s.models ?? "").split(",").filter(Boolean).slice(0, 3).map((m) => (
            <span key={m} className="tag">
              {shortModel(m)}
            </span>
          ))}
        </div>
      </td>
    ),
  },
  { id: "source", label: "Source", toggleable: true, defaultVisible: true, cell: (s) => <td>{s.source_id}</td> },
  {
    id: "project",
    label: "Project",
    toggleable: true,
    defaultVisible: true,
    cell: (s) => <td className="path">{s.project_path ? projectLabel(s.project_path) : "—"}</td>,
  },
  { id: "turns", label: "Turns", toggleable: true, defaultVisible: true, sortKey: "turns", thClassName: "num", cell: (s) => <td className="num">{s.turn_count}</td> },
  {
    id: "tokens",
    label: "Tokens",
    toggleable: true,
    defaultVisible: true,
    sortKey: "tokens",
    thClassName: "num",
    cell: (s) => <td className="num" data-tip={tokenSplitTitle(s.token_split)}>{fmtTokens(s.tokens)}</td>,
  },
  {
    id: "security",
    label: "Security",
    toggleable: true,
    defaultVisible: true,
    sortKey: "security",
    thClassName: "num",
    cell: (s) => (
      <td className="num">
        {s.finding_count > 0 && s.worst_severity ? (
          // A colored dot conveys the highest severity ("how bad"); the number is the total finding
          // count ("how many"). Keeping them visually distinct avoids reading "critical 40" as "40
          // critical findings". The full meaning is in the aria-label/title for SR + hover.
          <span
            className="sec-count"
            aria-label={`${s.finding_count} finding${s.finding_count === 1 ? "" : "s"}, highest severity ${s.worst_severity}`}
            data-tip={`${s.finding_count} finding${s.finding_count === 1 ? "" : "s"} · highest severity: ${s.worst_severity}`}
          >
            <span className={"sev-dot sev-" + s.worst_severity} aria-hidden="true" />
            {s.finding_count}
          </span>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
    ),
  },
  {
    id: "errors",
    label: "Errors",
    toggleable: true,
    defaultVisible: true,
    sortKey: "errors",
    thClassName: "num",
    cell: (s) => (
      <td
        className="num"
        data-tip={
          s.tool_call_count > 0
            ? `${s.tool_error_count}/${s.tool_call_count} tool calls returned an error (includes user-rejected/guardrail-blocked; see the session for the failure vs declined split)`
            : "no tool calls"
        }
      >
        {s.tool_error_count > 0 ? <span className="tool-err-stat">{s.tool_error_count}</span> : <span className="muted">—</span>}
      </td>
    ),
  },
  { id: "duration", label: "Duration", toggleable: true, defaultVisible: true, sortKey: "duration", thClassName: "num", cell: (s) => <td className="num">{fmtDuration(s.duration_ms)}</td> },
  {
    id: "cost",
    label: "Cost",
    toggleable: true,
    defaultVisible: false, // opt-in: cost lives on the session detail page; ccusage owns the cost story
    sortKey: "cost",
    thClassName: "num",
    cell: (s) => (
      <td className="num" data-tip={costTitle(s.unpriced_models)}>
        {fmtCost(s.cost)}
        {s.unpriced_models?.length ? <span className="warn-tag"> ⚠</span> : null}
      </td>
    ),
  },
  { id: "started", label: "Started", toggleable: true, defaultVisible: true, sortKey: "started", cell: (s) => <td>{fmtDate(s.started_at)}</td> },
];

const TOGGLEABLE = COLUMNS.filter((c) => c.toggleable);
// Pref key (localStorage cache lands at `agentlens.sessions.columns`, unchanged) — persisted to the
// server's writable store too, so the choice survives a cache-clear (see prefs.ts).
const COLS_PREF_KEY = "sessions.columns";

/** Normalize a stored id list to a valid visible-set, dropping unknown ids; null/non-array → defaults. */
function normalizeCols(ids: unknown): Set<string> {
  if (!Array.isArray(ids)) return new Set(TOGGLEABLE.filter((c) => c.defaultVisible).map((c) => c.id));
  const known = new Set(TOGGLEABLE.map((c) => c.id));
  return new Set(ids.filter((id): id is string => typeof id === "string" && known.has(id)));
}

/** First-paint visible set from the localStorage cache (reconciled with the server on mount). */
function loadVisibleCols(): Set<string> {
  return normalizeCols(loadPrefLocal<unknown>(COLS_PREF_KEY, null));
}

const PAGE = 50;
/** Identity-stable placeholder so the table renders empty (not crashing) before the first load. */
const EMPTY_PAGE = { total: 0, sessions: [] as SessionSummary[] };

// Filter option lists. Severity most-severe-first; error types grouped failures then rejections.
const SEVERITY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "critical", label: "critical" },
  { value: "high", label: "high" },
  { value: "medium", label: "medium" },
  { value: "low", label: "low" },
  { value: "info", label: "info" },
];
const ERROR_TYPE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "command-failed", label: "command failed" },
  { value: "file-state", label: "file state" },
  { value: "string-not-found", label: "string not found" },
  { value: "token-limit", label: "token limit" },
  { value: "other", label: "other" },
  { value: "user-rejected", label: "user rejected" },
  { value: "guardrail-blocked", label: "guardrail blocked" },
];

/** Compact gear control that lives in the last header cell of the table; opens a checkbox menu to
 * show/hide the toggleable columns. Uses a native <details> so open/close and keyboard/focus behaviour
 * come for free. */
function ColumnCustomizer({ visible, onToggle }: { visible: Set<string>; onToggle: (id: string, on: boolean) => void }) {
  const ref = useDetailsAutoClose();
  return (
    <details className="col-customizer" ref={ref}>
      <summary aria-label="Show or hide columns" data-tip="Show/hide columns">⚙</summary>
      <div className="col-menu" role="group" aria-label="Toggle columns">
        {TOGGLEABLE.map((c) => (
          <label key={c.id}>
            <input type="checkbox" checked={visible.has(c.id)} onChange={(e) => onToggle(c.id, e.target.checked)} />
            {c.label}
          </label>
        ))}
      </div>
    </details>
  );
}

export default function SessionsView() {
  const { get, set: setParam, pick } = useQueryState(["offset"]);
  const sources = useLookup<Source[]>("/sources", []);
  const projects = useLookup<Project[]>("/projects", []);
  const models = useLookup<string[]>("/models", []);
  const [visibleCols, setVisibleCols] = useState<Set<string>>(loadVisibleCols);

  const offset = Number(get("offset", "0"));

  // Set once the user toggles a column, so a server answer that arrives later can't undo the choice.
  const colsTouched = useRef(false);
  useEffect(() => {
    // Reconcile the localStorage-cached column choice with the server's stored value (source of truth
    // when a writable store is configured); no-op when it returns null.
    void fetchPref<unknown>(COLS_PREF_KEY).then((ids) => {
      if (ids != null && !colsTouched.current) setVisibleCols(normalizeCols(ids));
    });
  }, []);

  const qs = pick(["source", "project", "model", "q", "sort", "dir", "severity", "error_type", "pr"]);
  const pr = get("pr");
  // Default to main sessions only: subagents share their parent's slug, so listing them flat made
  // one task look like several "replicated" rows. They stay reachable via the filter and are nested
  // under their parent in the session detail view.
  qs.set("kind", get("kind") || "main");
  qs.set("limit", String(PAGE));
  qs.set("offset", String(offset));
  const { data, loading, error } = useFetch<{ total: number; sessions: SessionSummary[] }>("/sessions?" + qs.toString());
  const { total, sessions } = data ?? EMPTY_PAGE;

  function toggleColumn(id: string, on: boolean) {
    colsTouched.current = true;
    setVisibleCols((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      savePref(COLS_PREF_KEY, [...next]); // writes the localStorage cache + through to the server
      return next;
    });
  }

  // Sort is server-side (whole list, not just the page) and lives in the URL. Clicking the active
  // column flips direction; a new column adopts its default direction. Changing sort resets to page 1.
  const { sortKey, sortDir, onSort } = urlSort<SessionSort>({ get, set: setParam }, "started");

  const page = Math.floor(offset / PAGE) + 1;
  const pages = Math.max(1, Math.ceil(total / PAGE));

  // Columns to render, in registry order: non-toggleable always, toggleable when enabled.
  const shownCols = COLUMNS.filter((c) => !c.toggleable || visibleCols.has(c.id));

  return (
    <div>
      <h1 className="sr-only">Sessions</h1>
      <div className="filters">
        <SearchBox q={get("q")} onSearch={(q) => setParam({ q })} label="Search session names, projects and transcripts" placeholder="Search names, projects & transcripts…" />
        <SourceSelect value={get("source")} sources={sources} onChange={(v) => setParam({ source: v })} counts />
        <ProjectSelect value={get("project")} projects={projects} onChange={(v) => setParam({ project: v })} counts />
        <select aria-label="Filter by model" value={get("model")} onChange={(e) => setParam({ model: e.target.value })}>
          <option value="">all models</option>
          {models.map((m) => (
            <option key={m} value={m}>
              {shortModel(m)}
            </option>
          ))}
        </select>
        <select aria-label="Filter by kind" value={get("kind") || "main"} onChange={(e) => setParam({ kind: e.target.value })}>
          <option value="main">main only</option>
          <option value="all">main + subagents</option>
          <option value="subagent">subagents only</option>
        </select>
        <MultiSelect
          label="Security"
          options={SEVERITY_OPTIONS}
          selected={get("severity").split(",").filter(Boolean)}
          onChange={(next) => setParam({ severity: next.join(",") })}
        />
        <MultiSelect
          label="Errors"
          options={ERROR_TYPE_OPTIONS}
          selected={get("error_type").split(",").filter(Boolean)}
          onChange={(next) => setParam({ error_type: next.join(",") })}
        />
        {/* Set from a session's PR link; there is no picker, so the chip is how to clear it. */}
        {pr && (
          <span className="tag filter-chip">
            PR {pr}{" "}
            <button type="button" className="linkish" aria-label="Clear PR filter" onClick={() => setParam({ pr: "" })}>✕</button>
          </span>
        )}
      </div>

      <ErrorAlert error={error} />
      {loading ? (
        <Loading />
      ) : sessions.length === 0 ? (
        <div className="muted pad" role="status">No sessions match.</div>
      ) : (
        <table className="sessions">
          <thead>
            <tr>
              {shownCols.map((c) =>
                c.sortKey ? (
                  <SortHeader
                    key={c.id}
                    label={c.label}
                    sortKey={c.sortKey}
                    active={sortKey}
                    dir={sortDir}
                    onSort={onSort}
                    defaultDir={c.sortDefaultDir ?? "desc"}
                    className={c.thClassName}
                  />
                ) : (
                  <th key={c.id} className={c.thClassName}>
                    {c.label}
                  </th>
                ),
              )}
              <th className="col-th" aria-label="Columns">
                <ColumnCustomizer visible={visibleCols} onToggle={toggleColumn} />
              </th>
            </tr>
          </thead>
          <tbody>
            {sessions.map((s) => (
              <tr key={s.id}>
                {shownCols.map((c) => (
                  <Fragment key={c.id}>{c.cell(s, get("q"))}</Fragment>
                ))}
                <td className="col-td" />
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <Pager page={page} pages={pages} total={total} unit="sessions" onPage={(p) => setParam({ offset: String((p - 1) * PAGE) })} />
    </div>
  );
}
