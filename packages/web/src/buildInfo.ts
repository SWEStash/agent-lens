/**
 * The revision this SPA bundle was built from, stamped by vite.config.ts at build time (ADR-027).
 *
 * Distinct from the version /api/health reports, which is resolved by the *server* at runtime. They
 * match in a published install, because the CLI's prepack rebuilds the SPA after the release version
 * is written (#107). They diverge when an installed service is still running an older build, or in
 * development against a stale `pnpm build`. That mismatch is the single most useful thing the About page can tell you, so
 * it is surfaced rather than hidden.
 */
declare const __BUILD_VERSION__: string;

export const BUILD_VERSION: string = typeof __BUILD_VERSION__ === "string" ? __BUILD_VERSION__ : "unknown";

/** `git describe` says `v0.24.0` where npm says `0.24.0`: the same release, so the tag prefix is ignored. */
export function sameVersion(a: string, b: string): boolean {
  const bare = (v: string) => v.replace(/^v(?=\d)/, "");
  return bare(a) === bare(b);
}
