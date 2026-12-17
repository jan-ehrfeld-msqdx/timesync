import test from "node:test";
import assert from "node:assert/strict";
import { buildPayload } from "../sync.mjs";
import { TZ, baseConfig, teamboxCtx, entry } from "./common.mjs";

const build = (e, cfg = baseConfig()) => buildPayload(e, cfg, TZ, teamboxCtx());

test("client tag selects the project, activity the phase (by name)", () => {
  const r = build(entry("1", "Appointments", "09:00", "10:00", { tags: ["Acme"], note: "Kickoff" }));
  assert.equal(r.payload.project, 369);
  assert.equal(r.payload.phase, 1, "Abstimmungen");
  const r2 = build(entry("2", "Coding", "10:00", "11:00", { tags: ["Acme"] }));
  assert.equal(r2.payload.phase, 2, "falls back to the '*' phase");
});

test("tags are matched case-insensitively and a leading # is ignored", () => {
  const r = build(entry("1", "Coding", "09:00", "10:00", { tags: ["#acme"] }));
  assert.equal(r.payload.project, 369);
});

test("defaults are applied and a project's fields override them", () => {
  const a = build(entry("1", "Coding", "09:00", "10:00", { tags: ["Acme"] })).payload;
  assert.equal(a.rate, 38);
  assert.equal(a.employee, 721);
  assert.equal(a.pending, false);
  assert.equal(a.employeeFunction, 6);
  const b = build(entry("2", "Coding", "09:00", "10:00", { tags: ["Beta"] })).payload;
  assert.equal(b.rate, 45);
});

test("hours are rounded to 15 minutes", () => {
  assert.equal(build(entry("1", "Coding", "09:00", "09:55", { tags: ["Acme"] })).payload.hours, 1);     // 55 -> 60
  assert.equal(build(entry("2", "Coding", "09:00", "09:40", { tags: ["Acme"] })).payload.hours, 0.75);  // 40 -> 45
  assert.equal(build(entry("3", "Coding", "09:00", "09:05", { tags: ["Acme"] })).payload.hours, 0.25);  // never below one step
});

test("the description is localised label + note; no note gives just the label", () => {
  assert.equal(build(entry("1", "Appointments", "09:00", "10:00", { tags: ["Acme"], note: "Kickoff" })).payload.description, "Termin: Kickoff");
  assert.equal(build(entry("2", "Appointments", "09:00", "10:00", { tags: ["Acme"] })).payload.description, "Termin");
});

test("an empty label leaves the label out", () => {
  const cfg = baseConfig();
  cfg.projects.Acme.labels.Internal = "";
  const r = build(entry("1", "Internal", "09:00", "10:00", { tags: ["Acme"], note: "Training" }), cfg);
  assert.equal(r.payload.description, "Training");
});

test("Internal is skipped unless it carries the tag 'empowerment'", () => {
  const cfg = baseConfig({ skip_activities: { Internal: { unless_tags: ["empowerment"] } } });
  cfg.projects.Empowerment = { project: 500, phases: { "*": "Weiterbildung" } };
  const ctx = teamboxCtx();
  ctx.phases.set(500, [{ id: 9, name: "Weiterbildung", active: true, project: 500 }]);
  const skipped = buildPayload(entry("1", "Internal", "09:00", "10:00", { tags: ["Acme"] }), cfg, TZ, ctx);
  assert.ok(skipped.skipped, "not tracked");
  const booked = buildPayload(entry("2", "Internal", "09:00", "10:00", { tags: ["Empowerment"] }), cfg, TZ, ctx);
  assert.equal(booked.payload.project, 500);
});

test("without a matching client tag the fallback project is used", () => {
  const r = build(entry("1", "Coding", "09:00", "10:00", { tags: ["Unknown"] }));
  assert.equal(r.payload.project, 18);
  assert.equal(r.payload.phase, 305);
});

test("the date is the local day and no closing property is ever set", () => {
  const p = build(entry("1", "Coding", "09:00", "10:00", { tags: ["Acme"] })).payload;
  assert.equal(p.date, "2026-12-16");
  for (const k of ["closed", "isClosed", "closedOn"]) assert.ok(!(k in p));
});

test("git-enriched entries use their description without the activity label", () => {
  const e = entry("1", "Coding", "09:00", "10:00", { tags: ["Acme"], note: "ABC-123 Fix importer" });
  assert.equal(build(e).payload.description, "Entwicklung: ABC-123 Fix importer");
  assert.equal(build({ ...e, _noLabel: true }).payload.description, "ABC-123 Fix importer");
});
