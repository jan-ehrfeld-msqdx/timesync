import test from "node:test";
import assert from "node:assert/strict";
import { buildAttendance } from "../sync.mjs";
import { TZ, baseConfig, entry } from "./common.mjs";

const att = (entries, cfg = baseConfig()) => buildAttendance(entries, cfg, TZ, "2026-12-16");
const periods = (r) => r.payload.periods.map((p) => `${p.start}-${p.end}${p.isPause ? " pause" : ""}`);

test("attendance is extended when the bookings add up to more than the worked time", () => {
  const r = buildAttendance([entry("1", "Coding", "08:00", "10:00")], baseConfig(), TZ, "2026-12-16", 2.25);
  assert.equal(r.worked, 2.25);
  assert.equal(r.payload.periods[0].start, "7:45", "the extra time goes before the first start");
  assert.match(r.summary, /\+15 min work added/);
});

test("no break tracked: 30 minutes are added before 12:00 and the day starts earlier", () => {
  const r = att([entry("1", "Coding", "08:00", "16:00")]);
  assert.deepEqual(periods(r), ["7:30-11:30", "11:30-12:00 pause", "12:00-16:00"]);
  assert.equal(r.worked, 8);
});

test("a tracked break shorter than 30 minutes is topped up", () => {
  const r = att([entry("1", "Coding", "08:00", "12:00"), entry("2", "Break", "12:00", "12:15"), entry("3", "Coding", "12:15", "16:00")]);
  const pause = r.payload.periods.filter((p) => p.isPause);
  assert.equal(pause.length, 1);
  assert.equal(r.worked, 7.75);
  assert.match(r.summary, /\+15 min break added/);
});

test("a tracked break of 30 minutes or more is kept as it is", () => {
  const r = att([entry("1", "Coding", "08:00", "12:00"), entry("2", "Break", "12:00", "12:45"), entry("3", "Coding", "12:45", "16:00")]);
  assert.doesNotMatch(r.summary, /break added/);
  assert.equal(r.worked, 7.25);
});

test("breaks at the start or end of the day are skipped", () => {
  const r = att([entry("1", "Break", "08:00", "08:30"), entry("2", "Coding", "08:30", "16:00"), entry("3", "Break", "16:00", "16:30")]);
  const p = r.payload.periods;
  assert.equal(p[0].isPause, false);
  assert.equal(p[p.length - 1].isPause, false);
  assert.equal(r.worked, 7.5);
  assert.match(att([entry("1", "Break", "08:00", "09:00")]).problem, /only breaks/);
});

test("break names are case-insensitive", () => {
  const r = att([entry("1", "Coding", "08:00", "12:00"), entry("2", "BREAK", "12:00", "12:30"), entry("3", "Coding", "12:30", "15:00")]);
  assert.equal(r.payload.periods.filter((p) => p.isPause).length, 1);
  assert.doesNotMatch(r.summary, /break added/);
});

test("a gap of 10 minutes or more counts as a break", () => {
  const r = att([entry("1", "Coding", "08:00", "12:00"), entry("2", "Coding", "12:30", "16:00")]);
  assert.doesNotMatch(r.summary, /break added/);
  assert.equal(r.payload.periods.filter((p) => p.isPause).length, 1);
});

test("times are rounded to 15 minutes", () => {
  const r = att([entry("1", "Coding", "08:03", "11:58"), entry("2", "Coding", "12:31", "16:07")]);
  for (const p of r.payload.periods) for (const t of [p.start, p.end]) assert.ok(Number(t.split(":")[1]) % 15 === 0, `${t} is on the grid`);
});

test("the payload carries employee and date, and never a closing property", () => {
  const r = att([entry("1", "Coding", "08:00", "16:00")]);
  assert.equal(r.payload.employee, 721);
  assert.equal(r.payload.date, "2026-12-16");
  for (const k of ["closed", "isClosed", "closedOn"]) assert.ok(!(k in r.payload));
});

test("no entries: a problem is reported instead of a payload", () => {
  assert.ok(att([]).problem);
});
