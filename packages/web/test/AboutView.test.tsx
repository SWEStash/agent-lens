/**
 * /about — the diagnostics page (ADR-027). What matters here is that it reports honestly: a stale
 * schema, a non-loopback bind, and a server/UI version mismatch all have to be *visible*, because
 * each one silently invalidates what the rest of the app is showing you.
 */
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AboutResponse } from "../src/api";

const api = vi.fn();
vi.mock("../src/api", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/api");
  return { ...actual, api: (...args: unknown[]) => api(...args), SNAPSHOT: false };
});
// Pin the build stamp so the mismatch assertions are about the comparison, not the ambient revision.
vi.mock("../src/buildInfo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/buildInfo")>()),
  BUILD_VERSION: "v9.9.9-test",
}));

import AboutView from "../src/AboutView";

const base: AboutResponse = {
  versions: {
    app: "v9.9.9-test",
    app_source: "git",
    schema: 14,
    schema_expected: 14,
    schema_stale: false,
    detector: { expected: 8, in_data: [8], stale: false },
    classifier: { expected: 3, in_data: [3], stale: false },
  },
  paths: {
    config_file: null,
    data_dir: { path: "/home/u/.local/share/agent-lens", origin: "default" },
    archive: { path: "/home/u/.local/share/agent-lens/archive", origin: "fixed" },
    db: { path: "/home/u/.local/share/agent-lens/agent-lens.db", origin: "env" },
    triage_db: { path: "/home/u/.local/share/agent-lens/triage.db", origin: "fixed" },
  },
  server: { host: "127.0.0.1", host_origin: "default", port: 4477, loopback_only: true, restart_command: "systemctl --user restart agent-lens-server.service" },
  retention: { versions_keep_days: 90, origin: "default" },
  pricing: { origin: "default", models: 12, applied: [], invalid: [], unpriced: [] },
  sources: [{ label: "personal", agent: "claude-code", config_dir: "/home/u/.claude" }],
  storage: { db_bytes: 790_000_000, archive_bytes: 903_337_568, archive_files: 7522, last_ingested: "2026-07-30T12:00:00Z" },
};

async function renderAbout(patch: Partial<AboutResponse> = {}) {
  api.mockResolvedValue({ ...base, ...patch });
  const view = render(
    <MemoryRouter>
      <AboutView />
    </MemoryRouter>,
  );
  await waitFor(() => expect(screen.getByText("Versions")).toBeTruthy());
  return view;
}

beforeEach(() => {
  api.mockReset();
});
afterEach(cleanup);

describe("AboutView", () => {
  it("fetches /about", async () => {
    await renderAbout();
    expect(api).toHaveBeenCalledWith("/about");
  });

  it("shows each path with the layer it came from", async () => {
    await renderAbout();
    expect(screen.getByText("/home/u/.local/share/agent-lens/agent-lens.db")).toBeTruthy();
    expect(screen.getAllByText("fixed").length).toBe(2); // archive + triage store
    expect(screen.getByText("env")).toBeTruthy(); // the db path came from an env var
  });

  it("reports ingested bytes in binary units, not the archive's size on disk", async () => {
    await renderAbout();
    expect(screen.getByText(/861 MB/)).toBeTruthy(); // 903,337,568 B / 1024²
    expect(screen.getByText(/7,522 files/)).toBeTruthy();
    // The distinction is the whole reason the number is trustworthy — it must be stated, not implied.
    expect(screen.getByText(/not the archive folder/i)).toBeTruthy();
  });

  it("stays quiet when the server and UI builds agree", async () => {
    await renderAbout();
    expect(screen.queryByText(/differs from the server/i)).toBeNull();
  });

  it("stays quiet when only the tag's v prefix differs (git describe vs npm)", async () => {
    await renderAbout({ versions: { ...base.versions, app: "9.9.9-test" } });
    expect(screen.queryByText(/differs from the server/i)).toBeNull();
  });

  it("warns when the UI build differs from the server", async () => {
    await renderAbout({ versions: { ...base.versions, app: "v1.0.0-other" } });
    expect(screen.getByText(/differs from the server/i)).toBeTruthy();
    // The fix, not just the diagnosis: this platform's restart command.
    expect(screen.getByText("systemctl --user restart agent-lens-server.service")).toBeTruthy();
  });

  it("still says how to restart where there is no installed service", async () => {
    await renderAbout({ versions: { ...base.versions, app: "v1.0.0-other" }, server: { ...base.server, restart_command: null } });
    expect(screen.getByText("agent-lens serve")).toBeTruthy();
  });

  it("flags a stale schema and names the fix", async () => {
    await renderAbout({ versions: { ...base.versions, schema: 9, schema_stale: true } });
    expect(screen.getByText("stale")).toBeTruthy();
    expect(screen.getByText(/agent-lens ingest --full/)).toBeTruthy();
  });

  it("flags a non-loopback bind as the exposure it is", async () => {
    await renderAbout({ server: { ...base.server, host: "0.0.0.0", host_origin: "env", loopback_only: false } });
    expect(screen.getByText(/non-loopback bind/i)).toBeTruthy();
    expect(screen.getByText(/unauthenticated/i)).toBeTruthy();
  });

  it("names the setting to remove to undo a non-loopback bind, by where it came from", async () => {
    for (const [origin, fix] of [["env", "AGENT_LENS_HOST"], ["flag", "--host"], ["file", "server.host"]] as const) {
      const { unmount } = await renderAbout({ server: { ...base.server, host: "0.0.0.0", host_origin: origin, loopback_only: false } });
      expect(screen.getByText(fix)).toBeTruthy();
      expect(screen.getByText("AGENT_LENS_ALLOW_NONLOCAL")).toBeTruthy();
      unmount();
    }
  });

  it("points a stale detector at agent-lens metrics, not a full rebuild", async () => {
    await renderAbout({ versions: { ...base.versions, detector: { expected: 9, in_data: [8], stale: true } } });
    expect(screen.getByText(/Stored security findings came from v8/)).toBeTruthy();
    expect(screen.getByText("agent-lens metrics")).toBeTruthy();
    expect(screen.queryByText("agent-lens ingest --full")).toBeNull();
  });

  it("says where to fix a malformed price override", async () => {
    await renderAbout({ pricing: { ...base.pricing, invalid: ["claude-x"] } });
    expect(screen.getByText(/config\s+file listed under Paths/)).toBeTruthy();
  });

  it("says so when no config file is in use, rather than showing a blank", async () => {
    await renderAbout();
    expect(screen.getByText(/using built-in defaults/i)).toBeTruthy();
  });

  it("shows the engine versions that produced the stored data", async () => {
    await renderAbout();
    expect(screen.getByText(/All stored security findings came from v8/)).toBeTruthy();
    expect(screen.getByText(/All stored session categories came from v3/)).toBeTruthy();
  });

  it("names the re-run command when stored data predates this build", async () => {
    await renderAbout({
      versions: { ...base.versions, classifier: { expected: 3, in_data: [2], stale: true } },
    });
    expect(screen.getByText(/data is older/)).toBeTruthy();
    expect(screen.getByText(/agent-lens metrics/)).toBeTruthy();
  });

  it("says so when an engine has produced nothing yet", async () => {
    await renderAbout({
      versions: { ...base.versions, detector: { expected: 8, in_data: [], stale: false } },
    });
    expect(screen.getByText(/No security findings stored yet/)).toBeTruthy();
  });

  it("shows the retention window and where it came from", async () => {
    await renderAbout({ retention: { versions_keep_days: 30, origin: "env" } });
    // Scoped to the row: "env" also tags the db path in the fixture, so a bare query is ambiguous.
    const row = screen.getByText("Keep .versions").closest("tr")!;
    expect(within(row).getByText(/30 days/)).toBeTruthy();
    expect(within(row).getByText("env")).toBeTruthy();
  });

  it("explains an unknown version instead of leaving it bare", async () => {
    await renderAbout({ versions: { ...base.versions, app: "unknown", app_source: "unknown" } });
    expect(screen.getByText(/unreleased or archive build/i)).toBeTruthy();
  });
});
