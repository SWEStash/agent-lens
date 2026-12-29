import type { TokenSplit } from "./api";

export function fmtDuration(ms: number | null): string {
  if (!ms || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

export function fmtTokens(n: number): string {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(n);
}

/** A project's display name: the basename of its canonical root path. */
export function projectLabel(path: string): string {
  return path.replace(/^.*\//, "");
}

/** 512 B / 3.4 KB / 12 MB / 1.2 GB. Binary units (1 KB = 1024 B), used for every byte size in the UI. */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

export function fmtCost(n: number): string {
  return n >= 0.01 ? "$" + n.toFixed(2) : n > 0 ? "<$0.01" : "$0";
}

const COST_BASIS = "Estimated at API list prices (cache-aware)";

/**
 * Hover text for a cost figure. A model with no rate contributes $0 silently (ADR-028) — say so on
 * the number itself, because "$0" next to real usage otherwise reads as "this was free".
 */
export function costTitle(unpriced?: string[] | null): string {
  return unpriced?.length
    ? `No list price for ${unpriced.join(", ")} — this total is incomplete. ` +
      `Add rates under "pricing" in agent-lens.config.json, or upgrade for an updated table.`
    : COST_BASIS;
}

/** Hover breakdown of a token total into its four categories (cache kept, not hidden). */
export function tokenSplitTitle(s?: TokenSplit | null): string {
  if (!s) return "";
  return `input ${fmtTokens(s.input)} · output ${fmtTokens(s.output)} · cache-write ${fmtTokens(s.cache_creation)} · cache-read ${fmtTokens(s.cache_read)}`;
}

/** Work tokens: input + output + cache-write, EXCLUDING cache-read. Cache-read is an order of
 *  magnitude larger than the rest and would make every message read as roughly the same size, which
 *  is the same reason the dashboard mutes that series. The full split stays available via
 *  {@link tokenSplitTitle}. */
export function workTokens(s?: TokenSplit | null): number {
  if (!s) return 0;
  return s.input + s.output + s.cache_creation;
}

/** Wall-clock time only — for labels inside a single session, where the date is the same throughout
 *  and repeating it is noise. */
/** A percentage that is already ×100, to one decimal: 12.345 → "12.3%". */
export function fmtPct(v: number): string {
  return `${v.toFixed(1)}%`;
}

export function fmtClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function shortModel(m: string | null): string {
  if (!m) return "";
  // Claude Code stamps "<synthetic>" on locally-generated messages (no API call, $0 cost). The raw
  // angle-bracket literal reads as a glitch in dropdowns/tags, so show a friendly label. The stored
  // value and its (unpriced) cost handling are untouched.
  if (m === "<synthetic>") return "local";
  return m.replace(/^claude-/, "").replace(/-\d{8}$/, "");
}

/** The first 12 characters of a session id — what a session shows when it has no title. */
export function shortId(id: string): string {
  return id.slice(0, 12);
}

/** A session's display label: its title, else its short id. */
export function sessionLabel(title: string | null | undefined, id: string): string {
  return title || shortId(id);
}

/** The hover on a session title derived from its first prompt, because the agent recorded none. */
export const DERIVED_TITLE_TIP = "No title recorded; named from the first prompt";

/**
 * The effort these turns ran at (ADR-045): "high effort", "high, low effort", or "unknown effort" when
 * a model answered but none was recorded. Null when no model answered, or when an older server or
 * snapshot does not send the field.
 */
export function effortLabel(turns: Array<{ model: string | null; effort?: string | null }>): string | null {
  const answered = turns.filter((t) => t.effort !== undefined && (t.effort || (t.model && t.model !== "<synthetic>")));
  if (!answered.length) return null;
  const known = [...new Set(answered.flatMap((t) => (t.effort ? [t.effort] : [])))];
  return `${known.length ? known.join(", ") : "unknown"} effort`;
}
