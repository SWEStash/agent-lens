/**
 * `agent-lens` — the unified CLI. One binary dispatching the pipeline: collect → ingest → serve,
 * plus watch (resident collect+ingest) and service (install collect+ingest and/or serve as OS
 * services). Bundled into a single file by tsup so it installs as one npm package (ADR-010).
 */
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cac } from "cac";
import {
  acquireLock,
  collectAll,
  findRepoRoot,
  loadProjectFolders,
  loadSources,
  parseHours,
  parseTargets,
  pruneVersions,
  resolveArchiveDir,
  resolveConfigFile,
  resolveDataDir,
  resolveDbPath,
  resolveLockPath,
  resolvePricing,
  resolveRetention,
  resolveServerConfig,
  resolveVersion,
  runService,
  triageDbFor,
  UserError,
} from "@agent-lens/core";
import { runIngest, runMetrics } from "@agent-lens/ingest";
import { startServer, openReadonly, renderSessionExport, parseRedactionLevel } from "@agent-lens/server";
import { runWatch } from "./watch.js";
import { runBrowse, type BrowseOpts } from "./browse/index.js";
import { costReport, findingsReport, openStore, printReport, resolveSessionId, sessionsReport, textOpts, type ReportOpts } from "./report.js";

// `agent-lens --version`. Shared with the server's /api/health so the CLI and the web UI can never
// disagree about what build this is (ADR-027). A published install reports "0.9.6"; a clone reports
// the richer "v0.9.6-3-gabc1234", which is the more useful answer for a dev build.
function version(): string {
  return resolveVersion().version;
}

/**
 * The process's error boundary. A `UserError` is something the user typed or configured, so it
 * prints as one line and exits 1 — a stack trace there is noise the user can't act on. Anything
 * else is a bug, and is re-thrown with its stack intact rather than flattened into a message that
 * would read like their mistake.
 */
function die(e: unknown): never {
  if (e instanceof UserError) {
    console.error(`agent-lens: ${e.message}`);
    process.exit(1);
  }
  throw e;
}

/** Run `fn` under the single-instance lock so collect/ingest never overlap another run. */
function withLock(fn: () => void): void {
  const lock = acquireLock(resolveLockPath());
  if (!lock) {
    console.error("agent-lens: another collect/ingest run is in progress — skipping");
    return;
  }
  try {
    fn();
  } finally {
    lock.release();
  }
}

const cli = cac("agent-lens");

cli
  .command("collect", "Copy new session traces into the local archive")
  .option("--then-ingest", "Run ingest immediately after collecting")
  .action((opts: { thenIngest?: boolean }) => {
    withLock(() => {
      const s = collectAll();
      console.log(
        `agent-lens: collect done — ${s.sources} source(s), ${s.scanned} scanned, ${s.copied} copied, ` +
          `${s.appended} appended, ${s.diverged} diverged, ${s.compacted} compacted, ${s.snapshots} snapshots`,
      );
      if (opts.thenIngest) runIngest([]);
    });
  });

cli
  .command("ingest", "Build/update the SQLite projection from the archive")
  .option("--full", "Ignore incremental state and re-read every file")
  .option("--db <path>", "SQLite DB path (overrides AGENT_LENS_DB / config db)")
  .option("--archive <path>", "Archive directory")
  .action((opts: { full?: boolean; db?: string; archive?: string }) => {
    const argv: string[] = [];
    if (opts.full) argv.push("--full");
    if (opts.db) argv.push("--db", opts.db);
    if (opts.archive) argv.push("--archive", opts.archive);
    withLock(() => runIngest(argv));
  });

cli
  .command("serve", "Serve the web UI + read-only API on 127.0.0.1")
  .option("--port <n>", "HTTP port (overrides AGENT_LENS_PORT / config server.port; default 4477)")
  .option("--host <host>", "Bind host (overrides AGENT_LENS_HOST / config server.host; loopback only unless AGENT_LENS_ALLOW_NONLOCAL=1)")
  .option("--db <path>", "SQLite DB path (overrides AGENT_LENS_DB / config db)")
  .action(async (opts: { port?: string; host?: string; db?: string }) => {
    await startServer({ port: opts.port, host: opts.host, db: opts.db });
  });

cli
  .command("watch", "Watch sources and collect + ingest on change (resident process)")
  .option("--interval <sec>", "Also run on a fixed interval (seconds)")
  .option("--poll", "Use polling — for network filesystems where fs events don't fire")
  .action(async (opts: { interval?: string; poll?: boolean }) => {
    await runWatch({ intervalSec: opts.interval ? Number(opts.interval) : undefined, poll: !!opts.poll });
  });

cli
  .command("metrics", "Re-run classification, security detection, error typing and file changes over an already-ingested DB")
  .option("--db <path>", "SQLite DB path (overrides AGENT_LENS_DB / config db)")
  .action((opts: { db?: string }) => {
    runMetrics(opts.db ? ["--db", opts.db] : []);
  });

// Read-only reports over the store: a table by default, the API's JSON payload with --json.
const SINCE = "Only sessions started since: 24h, 7d, 2w, or a YYYY-MM-DD date";
const DB_OPT = "SQLite DB path (overrides AGENT_LENS_DB / config db)";

cli
  .command("sessions", "List recent sessions (table, or --json)")
  .option("--since <when>", SINCE)
  .option("--source <label>", "Only this source")
  .option("--project <project>", "Only this project: its path, or the last part of it")
  .option("--search <text>", "Full-text search over names, projects and transcripts")
  .option("--pr <pr>", "Only sessions that touched this PR: a number, owner/repo#n, or its URL")
  .option("--kind <kind>", "main (default), subagent, or all")
  .option("--limit <n>", "Rows to show (default 20)")
  .option("--json", "Print the API's JSON payload")
  .option("--db <path>", DB_OPT)
  .action((opts: ReportOpts & { search?: string; pr?: string; kind?: string }) => {
    const { page, text } = sessionsReport(openStore(opts.db), textOpts(opts));
    printReport(opts.json, page, text);
  });

cli
  .command("findings", "List security findings, open ones by default (table, or --json)")
  .option("--since <when>", SINCE)
  .option("--severity <level>", "critical, high, medium, low or info")
  .option("--status <status>", "open (default), dismissed, muted, or all")
  .option("--source <label>", "Only this source")
  .option("--project <project>", "Only this project: its path, or the last part of it")
  .option("--limit <n>", "Rows to show (default 50)")
  .option("--json", "Print the API's JSON payload")
  .option("--db <path>", DB_OPT)
  .action((opts: ReportOpts & { severity?: string; status?: string }) => {
    const { page, text } = findingsReport(openStore(opts.db), textOpts(opts));
    printReport(opts.json, page, text);
  });

cli
  .command("cost", "Estimated cost, sessions and tokens (all time, --today, or --since)")
  .option("--today", "Since local midnight")
  .option("--since <when>", SINCE)
  .option("--source <label>", "Only this source")
  .option("--json", "Print the API's JSON payload")
  .option("--db <path>", DB_OPT)
  .action((opts: ReportOpts & { today?: boolean }) => {
    const { overview, text } = costReport(openStore(opts.db), textOpts(opts));
    printReport(opts.json, overview, text);
  });

cli
  .command("browse", "Pick a session and read its transcript in the terminal; o opens it in the web UI")
  .option("--since <when>", SINCE)
  .option("--source <label>", "Only this source")
  .option("--project <project>", "Only this project: its path, or the last part of it")
  .option("--search <text>", "Full-text search over names, projects and transcripts")
  .option("--pr <pr>", "Only sessions that touched this PR: a number, owner/repo#n, or its URL")
  .option("--kind <kind>", "main (default), subagent, or all")
  .option("--limit <n>", "Sessions to list (default 500)")
  .option("--db <path>", DB_OPT)
  .action((opts: BrowseOpts) => runBrowse(textOpts(opts)));

cli
  .command("export <sessionId>", "Write a session to a shareable Markdown file (redacted by default); a unique id prefix works")
  .option("--out <file>", "Write to this file (default: stdout)")
  .option("--level <level>", "Redaction level: secrets (default) | structure")
  .option("--no-redact", "Verbatim, UNREDACTED output (opt-out)")
  .option("--db <path>", "SQLite DB path (overrides AGENT_LENS_DB / config db)")
  .action((sessionId: string, opts: { out?: string; level?: string; redact?: boolean; db?: string }) => {
    const { path: dbPath } = resolveDbPath(opts.db);
    if (!existsSync(dbPath)) {
      console.error(`agent-lens: db not found: ${dbPath} (run ingest first)`);
      process.exit(1);
    }
    // cac sets `redact:false` for --no-redact. Otherwise the level flag (default: secrets).
    const level = opts.redact === false ? "off" : parseRedactionLevel(opts.level);
    const db = openReadonly(dbPath);
    const out = renderSessionExport(db, resolveSessionId(db, String(sessionId)), level);
    if (!out) {
      console.error(`agent-lens: session not found: ${sessionId}`);
      process.exit(1);
    }
    if (opts.out) {
      writeFileSync(opts.out, out.markdown);
      console.error(`agent-lens: wrote ${out.filename} → ${opts.out} (redaction: ${level})`);
    } else {
      process.stdout.write(out.markdown);
    }
  });

cli
  .command(
    "service <action> [target]",
    "Install/uninstall/status OS services — action: install|uninstall|status; target: collector|server|all (default all)",
  )
  .option("--times <hours>", "Collector cadence: comma-separated hours 0-23 (default: 9,13,17,21)")
  .action((action: string, target: string | undefined, opts: { times?: string }) => {
    const targets = parseTargets(target);
    const hours = action === "install" ? parseHours(opts.times) : undefined;
    // The bundled CLI file is this module; bake its absolute path + node into every unit/plist/task.
    runService(action, { cliEntry: fileURLToPath(import.meta.url), hours, targets });
  });

cli
  .command("prune", "Delete .versions/ snapshots older than the retention window (dry run unless --apply)")
  .option("--apply", "Actually delete; without it, only list what would go")
  .option("--days <n>", "Retention window in days (default: AGENT_LENS_VERSIONS_KEEP_DAYS or 90)")
  .action((opts: { apply?: boolean; days?: string }) => {
    const keepDays = opts.days !== undefined ? Number(opts.days) : resolveRetention().keepDays;
    const apply = !!opts.apply;
    // Under the collect/ingest lock, so a snapshot is never deleted while an ingest is reading it.
    withLock(() => {
      const r = pruneVersions({ archiveBase: resolveArchiveDir(findRepoRoot()), keepDays, apply });
      const mb = (b: number) => Math.round(b / 1024 / 1024);
      for (const c of r.candidates) {
        console.log(`agent-lens: ${apply ? "removed" : "would remove"} ${c.path} (age ${c.ageDays}d, ${mb(c.bytes)} MB)`);
      }
      if (!r.candidates.length) {
        console.log(`agent-lens: nothing to prune (${r.scanned} snapshot dir(s) scanned, all within ${keepDays}d window)`);
      } else {
        const verb = apply ? "pruned" : "would prune";
        console.log(`agent-lens: ${verb} ${r.candidates.length}/${r.scanned} snapshot dir(s), ~${mb(r.bytes)} MB (window ${keepDays}d)`);
        if (!apply) console.log("agent-lens: dry run — pass --apply to delete");
      }
    });
  });

cli
  .command("config", "Show the effective configuration (sources, paths, server) and where each value came from")
  .action(() => {
    const repoRoot = findRepoRoot();
    const dataDir = resolveDataDir(repoRoot);
    const configFile = resolveConfigFile(repoRoot, dataDir);
    const { port, host, portOrigin, hostOrigin } = resolveServerConfig();
    const { path: dbPath, origin: dbOrigin } = resolveDbPath();
    const archive = resolveArchiveDir(repoRoot);
    const triageDb = triageDbFor(dbPath);
    const { keepDays, origin: keepOrigin } = resolveRetention();
    // resolvePricing, not installPricing: this command reports the table, and the Pricing block below
    // already lists what was rejected — the stderr warning would just say it twice.
    const pricing = resolvePricing();

    console.log("agent-lens config (precedence: flag > env > config file > default)\n");
    console.log("Paths");
    console.log(`  config file      ${configFile ?? "(none — using built-in default source)"}`);
    console.log(`  data dir         ${dataDir}${process.env.AGENT_LENS_DATA ? "  [env]" : ""}`);
    console.log(`  archive          ${archive}  [fixed: <data dir>/archive]`);
    console.log(`  db               ${dbPath}  [${dbOrigin}]`);
    console.log(`  triage db        ${triageDb}  [fixed: beside the db]`);
    console.log("\nServer");
    console.log(`  host             ${host}  [${hostOrigin}]`);
    console.log(`  port             ${port}  [${portOrigin}]`);
    console.log(`  non-local bind   ${process.env.AGENT_LENS_ALLOW_NONLOCAL ? "allowed (AGENT_LENS_ALLOW_NONLOCAL)" : "blocked (loopback only)"}`);
    console.log("\nRetention");
    console.log(`  .versions keep   ${keepDays} day(s)  [${keepOrigin}]`);
    console.log("\nPricing");
    console.log(`  models priced    ${Object.keys(pricing.table).length}  [${pricing.origin}]`);
    if (pricing.applied.length) console.log(`  overrides        ${pricing.applied.join(", ")}`);
    if (pricing.invalid.length) console.log(`  ignored (bad)    ${pricing.invalid.join(", ")}`);
    console.log("\nSources");
    for (const s of loadSources()) console.log(`  ${s.label.padEnd(14)} ${s.configDir}  (${s.agent})`);
    const folders = loadProjectFolders();
    if (folders.length) console.log("\nProject folders");
    for (const f of folders) console.log(`  ${f.folder}  →  ${f.project}`);
  });

cli.help();
cli.version(version());
// `serve` and `watch` are async, so their failures surface as a rejected promise cac never returns
// to us — the synchronous catch below would miss them entirely.
process.on("unhandledRejection", die);
try {
  cli.parse();
} catch (e) {
  die(e);
}
