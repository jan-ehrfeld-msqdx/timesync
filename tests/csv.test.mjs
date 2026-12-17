import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchEntries } from "../sources/csv.mjs";
import { HELPERS } from "../sync.mjs";
import { mkdtemp, TZ } from "./common.mjs";

// the real helpers, except that errors throw instead of ending the process
const helpers = { ...HELPERS, die: (m) => { throw new Error(m); } };
const from = new Date("2026-12-15T23:00:00Z");
const to = new Date("2026-12-16T23:00:00Z");

function load(csv, source, args = {}) {
  const dir = mkdtemp("csv");
  const file = join(dir, "export.csv");
  writeFileSync(file, csv);
  return fetchEntries({ day: "2026-12-16", tz: TZ, from, to, args, helpers, source: { type: "csv", file, ...source } });
}

test("reads semicolon CSV with start/end columns, tags and notes", async () => {
  const csv = "Category;Description;Tags;Start;End\nCoding;\"Fix \"\"importer\"\"\";Acme, #x;2026-12-16 09:00;2026-12-16 10:30\n";
  const [e] = await load(csv, { columns: { activity: "Category", note: "Description", tags: "Tags", start: "Start", end: "End" } });
  assert.equal(e.activity.name, "Coding");
  assert.equal(e.note.text, 'Fix "importer"');
  assert.deepEqual(e.note.tags.map((t) => t.label), ["Acme", "#x"]);
  assert.equal(e.duration.startedAt, "2026-12-16T08:00:00.000"); // local 09:00 = 08:00 UTC
  assert.equal(e.duration.stoppedAt, "2026-12-16T09:30:00.000");
});

test("separate date/time columns, a duration instead of an end, other date formats", async () => {
  const csv = "Date,Time,Dur\n16.12.2026,09:00,1:30\n";
  const [e] = await load(csv, { date_format: "DD.MM.YYYY", default_activity: "Work", columns: { start_date: "Date", start_time: "Time", duration: "Dur" } });
  assert.equal(e.activity.name, "Work");
  assert.equal(e.duration.stoppedAt, "2026-12-16T09:30:00.000");
});

test("entries outside the requested day are filtered out", async () => {
  const csv = "Start,End\n2026-12-15 09:00,2026-12-15 10:00\n2026-12-16 09:00,2026-12-16 10:00\n";
  const out = await load(csv, { columns: { start: "Start", end: "End" } });
  assert.equal(out.length, 1);
});

test("ids are stable across reads (so re-pushing updates instead of duplicating)", async () => {
  const csv = "Start,End,Note\n2026-12-16 09:00,2026-12-16 10:00,a\n";
  const cols = { columns: { start: "Start", end: "End", note: "Note" } };
  const [a] = await load(csv, cols);
  const [b] = await load(csv, cols);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^csv-/);
});

test("a row that cannot be read is ignored, the others stay", async () => {
  const csv = "Start,End\nnot a date,whatever\n2026-12-16 09:00,2026-12-16 10:00\n";
  const out = await load(csv, { columns: { start: "Start", end: "End" } });
  assert.equal(out.length, 1);
});

test("a missing column gives a clear error", async () => {
  await assert.rejects(load("A,B\n1,2\n", { columns: { start: "Start", end: "End" } }), /column "Start" not found/);
});
