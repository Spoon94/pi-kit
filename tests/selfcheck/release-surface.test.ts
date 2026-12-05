import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONFIG_KEYS } from "../../src/vigil-todo/lib/config.js";

/**
 * Release-surface and convention guards. These exist because "docs are in sync" was a
 * written convention that got skipped three times in a row; a test cannot be skipped.
 * Each parser is a pure helper so a negative probe can prove it catches a mismatch.
 */
const ROOT = new URL("../../", import.meta.url).pathname;
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const pkg = JSON.parse(read("package.json")) as { version: string; pi: { extensions: string[] }; files: string[] };

/** Pure: newest `## [x.y.z]` heading in a changelog body. */
export const newestChangelogVersion = (body: string): string | undefined =>
  body.match(/^## \[([^\]]+)\]/m)?.[1];

/** Pure: all `## [x.y.z]` headings, in file order. */
export const changelogVersions = (body: string): string[] =>
  [...body.matchAll(/^## \[([^\]]+)\]/gm)].map((m) => m[1]);

const semver = (v: string) => v.split(".").map(Number) as [number, number, number];
/** Pure: strictly descending, no duplicates, every entry valid SemVer or "Unreleased" at the top only. */
export const changelogOrderProblems = (versions: string[]): string[] => {
  const out: string[] = [];
  const seen = new Set<string>();
  versions.forEach((v, i) => {
    if (seen.has(v)) out.push(`duplicate heading [${v}]`);
    seen.add(v);
    const ok = v === "Unreleased" ? i === 0 : /^\d+\.\d+\.\d+$/.test(v);
    if (!ok) out.push(`invalid or misplaced heading [${v}]`);
  });
  const nums = versions.filter((v) => v !== "Unreleased").map(semver);
  for (let i = 1; i < nums.length; i++) {
    const [a, b] = [nums[i - 1], nums[i]];
    const desc = a[0] > b[0] || (a[0] === b[0] && (a[1] > b[1] || (a[1] === b[1] && a[2] > b[2])));
    if (!desc) out.push(`[${versions.filter((x) => x !== "Unreleased")[i]}] is not below its predecessor`);
  }
  return out;
};

/** Pure: `| \`key\` | … | default |` rows of a markdown config table, keyed by config name. */
export const configTableDefaults = (md: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of md.split("\n")) {
    const m = line.match(/^\|\s*`([A-Za-z]+)`\s*\|[^|]*\|[^|]*\|[^|]*\|\s*\*{0,2}([^|*]+?)\*{0,2}\s*\|/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
};

describe("release surface", () => {
  const changelog = read("CHANGELOG.md");
  const lock = JSON.parse(read("package-lock.json")) as { version: string; packages: Record<string, { version?: string }> };

  it("CHANGELOG's newest entry matches package.json version", () => {
    expect(newestChangelogVersion(changelog)).toBe(pkg.version);
  });
  it("package-lock.json version matches package.json (top-level and root package)", () => {
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""]?.version).toBe(pkg.version);
  });
  it("CHANGELOG headings are strictly descending SemVer with no duplicates", () => {
    expect(changelogOrderProblems(changelogVersions(changelog))).toEqual([]);
  });
  it("the package.json version heading is dated or marked Unreleased", () => {
    const line = changelog.split("\n").find((l) => l.startsWith(`## [${pkg.version}]`)) ?? "";
    expect(line).toMatch(/^## \[\d+\.\d+\.\d+\] - (\d{4}-\d{2}-\d{2}|Unreleased)$/);
  });
  it("both READMEs mention every extension listed in package.json pi.extensions", () => {
    for (const ext of pkg.pi.extensions) {
      const name = ext.replace(/^.*\//, "").replace(/\.ts$/, "");
      for (const readme of ["README.md", "README.zh-CN.md"]) {
        expect(read(readme), `${readme} should mention ${name}`).toContain(name);
      }
    }
  });
  it("every extension in pi.extensions exists on disk with docs and tests; tarball excludes the design archive", () => {
    for (const ext of pkg.pi.extensions) {
      expect(existsSync(join(ROOT, ext)), `${ext} is listed but missing`).toBe(true);
      const name = ext.replace(/^.*\//, "").replace(/\.ts$/, "");
      const hasDocs = existsSync(join(ROOT, "docs", `${name}.md`)) || existsSync(join(ROOT, "docs", name, "README.md"));
      expect(hasDocs, `${name} has no docs`).toBe(true);
      expect(existsSync(join(ROOT, "tests", name)), `${name} has no tests/`).toBe(true);
    }
    for (const required of ["extensions", "src", "docs"]) expect(pkg.files).toContain(required);
    expect(pkg.files).toContain("!docs/**/design");
  });
  it("every CONFIG_KEYS default matches the Default column of configuration.md", () => {
    const doc = configTableDefaults(read("docs/vigil-todo/configuration.md"));
    for (const key of Object.keys(CONFIG_KEYS)) {
      const def = (CONFIG_KEYS as Record<string, { default?: unknown }>)[key].default;
      expect(doc[key], `configuration.md has no row for ${key}`).toBeTruthy();
      if (typeof def === "number") expect(doc[key]).toMatch(new RegExp(`\\b${def}\\b`));
      else if (typeof def === "string") expect(doc[key]).toContain(def);
    }
  });
});

describe("release-surface parsers are proven by a negative probe", () => {
  it("changelogOrderProblems flags a duplicate, an out-of-order and a misplaced Unreleased", () => {
    expect(changelogOrderProblems(["0.4.0", "0.4.0"])).toContain("duplicate heading [0.4.0]");
    expect(changelogOrderProblems(["0.3.0", "0.4.0"])).toContain("[0.4.0] is not below its predecessor");
    expect(changelogOrderProblems(["0.4.0", "Unreleased"])).toContain("invalid or misplaced heading [Unreleased]");
    expect(changelogOrderProblems(["0.4.0", "0.3.1", "0.3.0"])).toEqual([]);
  });
  it("configTableDefaults reads the Default column, not the Max column", () => {
    const md = "| Key | Type | Min | Max | Default | Reload |\n|---|---|---|---|---|---|\n| `wipLimit` | int | 1 | 3 | **1** | Immediate |\n";
    expect(configTableDefaults(md)).toEqual({ wipLimit: "1" });
  });
  it("newestChangelogVersion ignores non-heading mentions of versions", () => {
    expect(newestChangelogVersion("see [0.9.9] in prose\n\n## [0.4.0] - 2026-12-06")).toBe("0.4.0");
    expect(newestChangelogVersion("no headings here")).toBeUndefined();
  });
});
