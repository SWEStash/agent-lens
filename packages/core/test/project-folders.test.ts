/** `projectFolders` in the config (ADR-044): folders whose sessions belong to another project. */
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProjectFolders } from "../dist/index.js";

let claudeDir: string | undefined;
beforeEach(() => {
  claudeDir = process.env.CLAUDE_DIR;
  delete process.env.CLAUDE_DIR;
});
afterEach(() => {
  if (claudeDir === undefined) delete process.env.CLAUDE_DIR;
  else process.env.CLAUDE_DIR = claudeDir;
});

describe("loadProjectFolders", () => {
  it("expands both paths", () => {
    expect(loadProjectFolders({ projectFolders: { "~/code/acme-items/": "$HOME/code/acme" } })).toEqual([
      { folder: join(homedir(), "code/acme-items"), project: join(homedir(), "code/acme") },
    ]);
  });

  it("is empty without the key or without a config file", () => {
    expect(loadProjectFolders({})).toEqual([]);
    expect(loadProjectFolders(null)).toEqual([]);
  });

  it("rejects a malformed mapping instead of filing sessions wrongly", () => {
    expect(() => loadProjectFolders({ projectFolders: ["~/code/acme-items"] })).toThrow(/projectFolders/);
    expect(() => loadProjectFolders({ projectFolders: { "~/code/acme-items": "" } })).toThrow(/acme-items/);
    expect(() => loadProjectFolders({ projectFolders: { "~/code/acme-items": 1 } })).toThrow(/acme-items/);
  });
});
