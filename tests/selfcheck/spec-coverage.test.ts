import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { extractFIds, missingFIds } from "./fids.js";

const ROOT = new URL("../../", import.meta.url).pathname;
const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
};

// Acceptance numbers retired by the §17.2 scope contraction (defer / adoption / heartbeat / claims / two-set).
// F96/F99 were heartbeat/adoption cases missing from the §17.2 list; they were removed with the modules.
const RETIRED = new Set([
  18, 27, 28, 34, 39, 62, 78,
  88, 92, 93, 94, 95, 96, 97, 98, 99, 100, 104, 105,
  90, 101, 103,
  56, 57, 63, 75, 79,
]);

it("every F number in spec §13 appears in test text (spec and tests stay linked)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const table = spec.slice(spec.indexOf("## 13."), spec.indexOf("## 14."));
  const ids = extractFIds(table);
  expect(ids.length).toBeGreaterThanOrEqual(105);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  expect(missingFIds(table, corpus).filter((n) => !RETIRED.has(n))).toEqual([]);
});

it("the F-id checker reports a missing id and accepts a present one", () => {
  expect(missingFIds("| F999 | synthetic acceptance case |", "no ids in this corpus")).toEqual([999]);
  expect(missingFIds("| F999 | synthetic acceptance case |", "test F999 exists")).toEqual([]);
});

it("the eight-aspect matrix exists and covers all eight rows", () => {
  const doc = readFileSync(join(ROOT, "docs/vigil-todo/quality-matrix.md"), "utf8");
  for (const k of ["Performance", "Resilience", "Configurability", "Usability", "Extensibility", "Self-verification", "Clearing todos", "Forced halt"]) {
    expect(doc).toContain(k);
  }
});

it("entry-level F numbers must have event-order assertions under tests/vigil-todo/integration/ (G2)", () => {
  const ENTRY_F = ["F6", "F7", "F8", "F10", "F38", "F61", "F71", "F72", "F74"];
  const corpus = walk(join(ROOT, "tests/vigil-todo/integration"))
    .map((f) => readFileSync(f, "utf8")).join("\n");
  const missing = ENTRY_F.filter((id) => !new RegExp(`\\b${id}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§18 F106-F111 all appear in test text (R21 / deadlock visibility)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const start = spec.indexOf("### 18.4");
  const end = spec.indexOf("## 19.");
  const section = spec.slice(start, end > start ? end : undefined);
  const ids = extractFIds(section);
  expect(ids).toEqual([106, 107, 108, 109, 110, 111]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  const missing = ids.filter((n) => !new RegExp(`\\bF${n}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§19 F112-F122 all appear in test text (completeness/guidance/truncation/coverage gate)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const start = spec.indexOf("### 19.6");
  const end = spec.indexOf("## 20.");
  const section = spec.slice(start, end > start ? end : undefined);
  const ids = extractFIds(section);
  expect(ids).toEqual([112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  const missing = ids.filter((n) => !new RegExp(`\\bF${n}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§20 F123-F132 all appear in test text (/vt clear)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 21.");
  const section = spec.slice(spec.indexOf("### 20.4"), end > 0 ? end : undefined);
  const ids = extractFIds(section);
  expect(ids).toEqual([123, 124, 125, 126, 127, 128, 129, 130, 131, 132]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  const missing = ids.filter((n) => !new RegExp(`\\bF${n}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§21 F133-F136 all appear in test text (full halt brake)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 22.");
  const section = spec.slice(spec.indexOf("### 21.3"), end > 0 ? end : undefined);
  const ids = extractFIds(section);
  expect(ids).toEqual([133, 134, 135, 136]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  const missing = ids.filter((n) => !new RegExp(`\\bF${n}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§22 F137-F143 all appear in test text (onboarding)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 23.");
  const section = spec.slice(spec.indexOf("### 22.3"), end > 0 ? end : undefined);
  const ids = extractFIds(section);
  expect(ids).toEqual([137, 138, 139, 140, 141, 142, 143]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  expect(missingFIds(section, corpus)).toEqual([]);
});

it("§23 F148-F156 all appear in test text (fast wake)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 24.");
  const section = spec.slice(spec.indexOf("### 23.3"), end > 0 ? end : undefined);
  const ids = extractFIds(section);
  expect(ids.filter((n) => n >= 148)).toEqual([148, 149, 150, 151, 152, 153, 154, 155, 156]);   // §23.3 also cites F38 semantics, F152b is prose
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  expect(missingFIds(section, corpus)).toEqual([]);
});

it("§24 F157-F164 all appear in test text (no TUI flicker)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 25.");
  const section = spec.slice(spec.indexOf("### 24.4"), end > 0 ? end : undefined);
  const ids = extractFIds(section);
  expect(ids.filter((n) => n >= 157)).toEqual([157, 158, 159, 160, 161, 162, 163, 164]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  expect(missingFIds(section, corpus)).toEqual([]);
});

it("§25 F165-F170 all appear in test text (bg_run freshness order)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 26.");
  const section = spec.slice(spec.indexOf("### 25.4"), end > 0 ? end : undefined);
  const ids = extractFIds(section);
  expect(ids.filter((n) => n >= 165)).toEqual([165, 166, 167, 168, 169, 170]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  expect(missingFIds(section, corpus)).toEqual([]);
});

it("§26 F171-F178 all appear in test text (panel priority)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 27.");
  const section = spec.slice(spec.indexOf("### 26.4"), end > 0 ? end : undefined);
  const ids = extractFIds(section);
  expect(ids.filter((n) => n >= 171)).toEqual([171, 172, 173, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185, 186, 187, 188, 189, 190, 191]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  expect(missingFIds(section, corpus)).toEqual([]);
});

it("§27 F192-F199 all appear in test text (breathing light)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const section = spec.slice(spec.indexOf("### 27.4"));
  const ids = extractFIds(section);
  expect(ids.filter((n) => n >= 192)).toEqual([192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216]);
  const corpus = walk(join(ROOT, "tests")).map((f) => readFileSync(f, "utf8")).join("\n");
  expect(missingFIds(section, corpus)).toEqual([]);
});

it("§28 A1-A10 each appear in test text (stale-task cleanup)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const section = spec.slice(spec.indexOf("### 28.3"));
  const ids = [...new Set([...section.matchAll(/\|\s*A(\d+)\s*\|/g)].map((m) => `A${m[1]}`))];
  expect(ids).toEqual(["A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10"]);
  // Exclude this file: asserting that the ids appear somewhere must not be satisfied by this list itself.
  const corpus = walk(join(ROOT, "tests"))
    .filter((f) => !f.endsWith("spec-coverage.test.ts"))
    .map((f) => readFileSync(f, "utf8"))
    .join("\n");
  const missing = ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§29 C1-C11 each appear in test text (clear by ids)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 30.");
  const section = spec.slice(spec.indexOf("### 29.3"), end > 0 ? end : undefined);
  const ids = [...new Set([...section.matchAll(/\|\s*(C\d+)\s*\|/g)].map((m) => m[1]))];
  expect(ids).toEqual(["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11"]);
  const corpus = walk(join(ROOT, "tests"))
    .filter((f) => !f.endsWith("spec-coverage.test.ts"))
    .map((f) => readFileSync(f, "utf8")).join("\n");
  const missing = ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§30 P1-P10 each appear in test text (programmatic API)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const end = spec.indexOf("## 33.");
  const section = spec.slice(spec.indexOf("### 30.3"), end > 0 ? end : undefined);
  const ids = [...new Set([...section.matchAll(/\|\s*(P\d+)\s*\|/g)].map((m) => m[1]))];
  expect(ids).toEqual(["P1", "P2", "P3", "P4", "P5", "P6", "P7", "P8", "P9", "P10"]);
  const corpus = walk(join(ROOT, "tests"))
    .filter((f) => !f.endsWith("spec-coverage.test.ts"))
    .map((f) => readFileSync(f, "utf8")).join("\n");
  const missing = ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§31 R1-R12 each appear in test text (relay-bg takeover)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const section = spec.slice(spec.indexOf("### 31.3"));
  const ids = [...new Set([...section.matchAll(/\|\s*(R\d+)\s*\|/g)].map((m) => m[1]))];
  expect(ids).toEqual(["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10", "R11", "R12"]);
  const corpus = walk(join(ROOT, "tests"))
    .filter((f) => !f.endsWith("spec-coverage.test.ts"))
    .map((f) => readFileSync(f, "utf8")).join("\n");
  const missing = ids.filter((id) => !new RegExp(`\\b${id}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§32 Q1-Q10 each appear in test text (retry policy)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const section = spec.slice(spec.indexOf("### 32.3"));
  const ids = [...new Set([...section.matchAll(/\|\s*(Q\d+)\s*\|/g)].map((m) => m[1]))];
  expect(ids).toEqual(["Q1", "Q2", "Q3", "Q4", "Q5", "Q6", "Q7", "Q8", "Q9", "Q10"]);
  const corpus = walk(join(ROOT, "tests"))
    .filter((f) => !f.endsWith("spec-coverage.test.ts"))
    .map((f) => readFileSync(f, "utf8")).join("\n");
  // Q10 is the docs/selfcheck/verify gate itself: this suite plus release-surface is its coverage.
  const missing = ids.filter((id) => id !== "Q10" && !new RegExp(`\\b${id}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("§33 U1-U10 each appear in test text (parked panel)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const section = spec.slice(spec.indexOf("### 33.3"));
  const ids = [...new Set([...section.matchAll(/\|\s*(U\d+)\s*\|/g)].map((m) => m[1]))];
  expect(ids).toEqual(["U1", "U2", "U3", "U4", "U5", "U6", "U7", "U8", "U9", "U10"]);
  const corpus = walk(join(ROOT, "tests"))
    .filter((f) => !f.endsWith("spec-coverage.test.ts"))
    .map((f) => readFileSync(f, "utf8")).join("\n");
  // U10 is the docs/selfcheck/verify gate itself (covered by this suite + release-surface).
  const missing = ids.filter((id) => id !== "U10" && !new RegExp(`\\b${id}\\b`).test(corpus));
  expect(missing).toEqual([]);
});

it("the sub-agent dispatch doc exists and covers the key boundaries (atomic flow/poller/halt/no auto re-attach)", () => {
  const doc = readFileSync(join(ROOT, "docs/vigil-todo/dispatching-agents.md"), "utf8");
  for (const needle of [
    "Two-step atomic flow",
    "Do not manually call",
    "Idempotent poller pattern",
    "cannot kill the independent agent itself",
    "No automatic re-attach",
    "duplicate the dispatch",
    "fp:stale",
    'todo({action:"verify", id})',
  ]) expect(doc, needle).toContain(needle);
  expect(readFileSync(join(ROOT, "README.md"), "utf8")).toContain("docs/vigil-todo/dispatching-agents.md");
});

it("the spec document has no duplicate top-level sections (F102)", () => {
  const spec = readFileSync(join(ROOT, "docs/vigil-todo/design/specs/2026-11-21-vigil-todo-design.md"), "utf8");
  const sections = [...spec.matchAll(/^## (\d+)\./gm)].map((m) => m[1]);
  expect(sections.length).toBeGreaterThan(10);
  expect(new Set(sections).size).toBe(sections.length);
});
