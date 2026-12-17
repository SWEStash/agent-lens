import { describe, expect, it } from "vitest";
import { resolveBuildVersion } from "../buildVersion";
import { sameVersion } from "../src/buildInfo";

describe("resolveBuildVersion", () => {
  const describeAs = (v: string | null) => () => v;

  it("stamps the release version once semantic-release has written it to the CLI manifest", () => {
    // The release job's gate build ran before the tag existed, so git still describes the last release.
    expect(resolveBuildVersion("0.24.0", describeAs("v0.23.0-1-gcd5c9d6"))).toBe("0.24.0");
  });

  it("falls back to git describe while the manifest holds a placeholder", () => {
    expect(resolveBuildVersion("0.0.0-development", describeAs("v0.24.0-3-gabc1234"))).toBe("v0.24.0-3-gabc1234");
    expect(resolveBuildVersion(undefined, describeAs("v0.24.0"))).toBe("v0.24.0");
  });

  it("says unknown when neither source is available", () => {
    expect(resolveBuildVersion("0.0.0-development", describeAs(null))).toBe("unknown");
  });
});

describe("sameVersion", () => {
  it("treats a tag and its npm version as the same release", () => {
    expect(sameVersion("v0.24.0", "0.24.0")).toBe(true);
    expect(sameVersion("0.24.0", "0.24.0")).toBe(true);
  });

  it("still tells different builds apart", () => {
    expect(sameVersion("v0.23.0-1-gcd5c9d6", "0.24.0")).toBe(false);
    expect(sameVersion("v0.24.0-dirty", "0.24.0")).toBe(false);
  });
});
