#!/usr/bin/env node
// Release gate: git-aware checks that must NOT live in vitest (detached worktrees and
// shallow clones have no history). Run before `npm publish`:  npm run release:check
//
// Exit codes: 0 pass · 1 a check failed · 2 usage/environment problem
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const sh = (cmd) => execSync(cmd, { encoding: "utf8" }).trim();
const fail = (m) => { console.error(`  ✗ ${m}`); return false; };
const ok = (m) => { console.log(`  ✓ ${m}`); return true; };
let clean = true;
const check = (cond, msg) => { clean = (cond ? ok(msg) : fail(msg)) && clean; return cond; };

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const changelog = readFileSync("CHANGELOG.md", "utf8");
const semver = (v) => v.split(".").map(Number);
const cmp = (a, b) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) return x[i] - y[i]; } return 0; };

console.log(`release:check for ${pkg.name}@${pkg.version}`);

// 1. Working tree is clean and we are on main
console.log("\n[tree]");
const branch = sh("git rev-parse --abbrev-ref HEAD");
check(branch === "main", `on main (currently ${branch})`);
const dirty = sh("git status --porcelain").split("\n").filter((l) => l && !l.endsWith("node_modules"));
check(dirty.length === 0, `working tree clean${dirty.length ? ` (${dirty.join(", ")})` : ""}`);

// 2. Version agreement across package.json / lockfile / changelog (dated, not Unreleased)
console.log("\n[version]");
check(lock.version === pkg.version && lock.packages?.[""]?.version === pkg.version, "package-lock.json agrees with package.json");
const heading = changelog.split("\n").find((l) => l.startsWith(`## [${pkg.version}]`));
check(!!heading, `CHANGELOG has a [${pkg.version}] heading`);
check(/^## \[\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2}$/.test(heading ?? ""), "that heading is dated (not Unreleased)");

// 3. SemVer direction vs the previous release
console.log("\n[semver]");
const tags = sh("git tag -l 'v*'").split("\n").filter(Boolean).map((t) => t.slice(1));
const prev = tags.sort(cmp).at(-1);
if (!prev) {
  console.log("  · no previous tag — first release, direction check skipped");
} else {
  check(cmp(pkg.version, prev) > 0, `${pkg.version} is newer than the previous tag v${prev}`);
  const mainDiff = sh(`git diff --name-only v${prev}..HEAD`);
  const newExt = (JSON.parse(sh(`git show v${prev}:package.json`)).pi?.extensions?.length ?? 0) < pkg.pi.extensions.length;
  const newApi = mainDiff.split("\n").some((f) => /src\/[^/]+\/api\.ts$/.test(f) && !sh(`git ls-tree v${prev} -- ${f}`));
  const [M, m, p] = semver(pkg.version), [PM, Pm] = semver(prev);
  const minor = M > PM || (M === PM && m > Pm);
  check(!(newExt && !minor), `new extension requires a MINOR bump${newExt ? (minor ? "" : " — only a PATCH was bumped") : " (none added)"}`);
  check(!(newApi && !minor), `new programmatic API requires a MINOR bump${newApi ? (minor ? "" : " — only a PATCH was bumped") : " (none added)"}`);
}

// 4. Every merged PR since the previous tag is named in the current CHANGELOG section
console.log("\n[changelog coverage]");
if (!prev) {
  console.log("  · no previous tag — coverage check skipped");
} else {
  const section = changelog.slice(changelog.indexOf(`## [${pkg.version}]`), changelog.indexOf("## [", changelog.indexOf(`## [${pkg.version}]`) + 1));
  // Docs/test/chore PRs do not change what users get, so they need no changelog line —
  // otherwise every "cite the last PR" fix would itself need citing, forever.
  const NON_RELEASE = /^(docs|test|chore)\b/;
  const lines = sh(`git log v${prev}..HEAD --oneline`).split("\n").map((l) => l.replace(/^[0-9a-f]+\s/, ""));   // drop the SHA so ^ anchors on the type
  const merged = [...new Set(lines.filter((l) => !NON_RELEASE.test(l)).map((l) => l.match(/\(#(\d+)\)/)?.[1]).filter(Boolean).map((n) => `#${n}`))];
  const skipped = lines.filter((l) => NON_RELEASE.test(l) && /\(#\d+\)/.test(l)).length;
  const missing = merged.filter((pr) => !section.includes(pr));
  check(missing.length === 0, merged.length
    ? `${merged.length} release-affecting merged PR(s) since v${prev} are all cited in [${pkg.version}]${missing.length ? ` — missing ${missing.join(" ")}` : ""}${skipped ? ` (${skipped} docs/chore PR(s) exempt)` : ""}`
    : "no release-affecting merged PRs since the previous tag");
}

// 5. Tarball hygiene
console.log("\n[tarball]");
const pack = sh("npm pack --dry-run 2>&1");
const leak = pack.split("\n").filter((l) => /design\/|node_modules|__probe|\.tmp$/.test(l));
check(leak.length === 0, `npm pack excludes the design archive, node_modules and probes${leak.length ? ` (${leak.length} leak(s))` : ""}`);
const files = Number(pack.match(/total files: (\d+)/)?.[1] ?? 0);
check(files > 0, `tarball has ${files} files`);

console.log(clean ? "\nrelease:check passed" : "\nrelease:check FAILED");
process.exit(clean ? 0 : 1);
