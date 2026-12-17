// Build-time only: imported by vite.config.ts, never by the app. Resolves the version stamped into
// the bundle as __BUILD_VERSION__ (ADR-027), so the About page can flag a SPA that doesn't match the
// server serving it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** A committed manifest never carries a real version, only the release placeholders (core's isPlaceholder). */
const isPlaceholder = (v: string): boolean => v.startsWith("0.0.0");

/**
 * Mirrors core's resolveVersion chain, so a published build stamps exactly what its server reports:
 *   1. the CLI manifest's version, when it is not a 0.0.0* placeholder. @semantic-release/npm writes
 *      the real version there before packing, and the CLI's prepack rebuilds this bundle (#107).
 *   2. `git describe`: a clone, or the release job's gate build, which runs before the tag exists.
 *   3. "unknown".
 */
export function resolveBuildVersion(cliVersion: string | undefined, describe: () => string | null): string {
  if (cliVersion && !isPlaceholder(cliVersion)) return cliVersion;
  return describe() || "unknown";
}

function readCliVersion(webDir: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(resolve(webDir, "../cli/package.json"), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

function gitDescribe(cwd: string): string | null {
  try {
    return execFileSync("git", ["describe", "--tags", "--always", "--dirty"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null; // no git, no tags, or a source archive
  }
}

export function buildVersion(webDir: string): string {
  return resolveBuildVersion(readCliVersion(webDir), () => gitDescribe(webDir));
}
