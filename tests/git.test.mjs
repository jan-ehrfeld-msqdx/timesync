import test from "node:test";
import assert from "node:assert/strict";
import { enrich } from "../enrichers/git.mjs";
import { makeRepo, entry } from "./common.mjs";

const helpers = {
  parseTs: (s) => new Date(s + "Z"),
  fmtTs: (d) => d.toISOString().slice(0, 23),
  clientOf: (e) => e.note?.tags?.[0]?.key,
};
const from = new Date("2026-12-15T23:00:00Z");
const to = new Date("2026-12-16T23:00:00Z");
const run = (entries, settings) => enrich({ entries, settings, helpers, from, to });
// entries are local time (UTC+1): 09:00-10:00 local = 08:00-09:00 UTC; commit times below are UTC
const coding = (id = "e1", f = "09:00", t = "10:00", o = {}) => entry(id, "Coding", f, t, o);

test("ticket from the commit message; the ticket goes into the description", async () => {
  const r = makeRepo();
  r.commit("08:10", "ABC-1: Fix importer");
  const [out] = await run([coding()], { repos: [{ path: r.dir }] });
  assert.equal(out.note.text, "ABC-1 Fix importer");
  assert.equal(out._noLabel, true);
});

test("ticket from the branch name (pattern) and from a bare number with ticket_prefix", async () => {
  const r = makeRepo();
  r.branch("08:05", "feature/ABC-7-login");
  r.commit("08:10", "Add form");
  r.branch("08:35", "fix/124-error-fixes");
  r.commit("08:40", "Handle null");
  const out = await run([coding()], { ticket_prefix: "ABC", repos: [{ path: r.dir }] });
  assert.deepEqual(out.map((o) => o.note.text), ["ABC-7 Add form", "ABC-124 Handle null"]);
});

test("branch type: staging -> Konfiguration, release/x -> Release x", async () => {
  const r = makeRepo();
  r.branch("08:05", "staging");
  r.commit("08:10", "Tweak settings");
  r.branch("08:35", "release/1.0.0");
  r.commit("08:40", "Bump");
  const out = await run([coding()], { repos: [{ path: r.dir }] });
  assert.deepEqual(out.map((o) => o.note.text), ["Konfiguration: Tweak settings", "Release 1.0.0: Bump"]);
});

test("the ticket prefix depends on the client tag; '*' is the fallback; no prefix keeps the bare number", async () => {
  const r = makeRepo();
  r.branch("08:05", "feature/55-thing");
  r.commit("08:10", "Work");
  const prefixes = { Acme: "ACME", Beta: "BETA-", "*": "ABC" };
  const text = async (tag, ticket_prefix) =>
    (await run([coding("e", "09:00", "10:00", { tags: tag ? [tag] : [] })], { ticket_prefix, repos: [{ path: r.dir }] }))[0].note.text;
  assert.equal(await text("Acme", prefixes), "ACME-55 Work");
  assert.equal(await text("Beta", prefixes), "BETA-55 Work");
  assert.equal(await text("Other", prefixes), "ABC-55 Work");
  assert.equal(await text("Acme", undefined), "55 Work");
});

test("no ticket: commits on one branch are grouped and described by the branch name", async () => {
  const r = makeRepo();
  r.branch("08:05", "feature/new-slider");
  r.commit("08:10", "Style arrows");
  r.commit("08:20", "Autoplay");
  const out = await run([coding()], { repos: [{ path: r.dir }] });
  assert.equal(out.length, 1);
  assert.equal(out[0].note.text, "new slider");
});

test("the entry's slots are split between tickets, newest commit first, durations stay inside the entry", async () => {
  const r = makeRepo();
  r.branch("08:05", "feature/1-a");
  r.commit("08:10", "One");
  r.branch("08:35", "feature/2-b");
  r.commit("08:40", "Two");
  const out = await run([coding("e1", "09:00", "10:00")], { repos: [{ path: r.dir }] });
  assert.equal(out.length, 2);
  const mins = out.map((o) => (helpers.parseTs(o.duration.stoppedAt) - helpers.parseTs(o.duration.startedAt)) / 60000);
  assert.deepEqual(mins, [30, 30]);
  assert.equal(out[0].duration.startedAt, "2026-12-16T08:00:00.000");
  assert.equal(out[1].duration.stoppedAt, "2026-12-16T09:00:00.000");
});

test("more commits than 15-minute slots: only the newest fit, the oldest are left out", async () => {
  const r = makeRepo();
  r.branch("08:00", "feature/9-x");
  for (const [t, m] of [["08:05", "c1"], ["08:15", "c2"], ["08:25", "c3"], ["08:50", "outside"]]) r.commit(t, m);
  const [out] = await run([coding("e1", "09:00", "09:30")], { repos: [{ path: r.dir }] }); // 08:00-08:30 UTC = 2 slots
  assert.match(out.note.text, /c2/);
  assert.match(out.note.text, /c3/);
  assert.doesNotMatch(out.note.text, /c1/, "oldest commit left out");
  assert.doesNotMatch(out.note.text, /outside/, "commit after the entry is ignored");
});

test("only my own commits: colleagues and look-alike addresses are ignored", async () => {
  const r = makeRepo("me@example.com");
  r.branch("08:05", "feature/3-z");
  r.commit("08:10", "Mine");
  r.commit("08:15", "Colleague", { email: "colleague@example.com" });
  r.commit("08:20", "Lookalike", { email: "me@example.com.evil" });
  const [out] = await run([coding()], { repos: [{ path: r.dir }] });
  assert.match(out.note.text, /Mine/);
  assert.doesNotMatch(out.note.text, /Colleague|Lookalike/);
});

test("commits outside the entry's time range are ignored; the entry stays as it is", async () => {
  const r = makeRepo();
  r.commit("12:00", "ABC-1 Later that day"); // 13:00 local
  const e = coding("e1", "09:00", "10:00", { note: "original" });
  const [out] = await run([e], { repos: [{ path: r.dir }] });
  assert.equal(out.note.text, "original");
  assert.ok(!out._noLabel);
});

test("a repo tag restricts commits to entries of that client", async () => {
  const r = makeRepo();
  r.commit("08:10", "ABC-1 Fix");
  const acme = await run([coding("a", "09:00", "10:00", { tags: ["Acme"] })], { repos: [{ path: r.dir, tag: "Acme" }] });
  assert.equal(acme[0].note.text, "ABC-1 Fix");
  const beta = await run([coding("b", "09:00", "10:00", { tags: ["Beta"], note: "n" })], { repos: [{ path: r.dir, tag: "Acme" }] });
  assert.equal(beta[0].note.text, "n");
});

test("only the configured activities are enriched", async () => {
  const r = makeRepo();
  r.commit("08:10", "ABC-1 Fix");
  const e = entry("m", "Meeting", "09:00", "10:00", { note: "sync" });
  const [out] = await run([e], { repos: [{ path: r.dir }] });
  assert.equal(out.note.text, "sync");
});

test("note_format variants always end up with the ticket in the text", async () => {
  const r = makeRepo();
  r.commit("08:10", "ABC-1: Fix importer");
  for (const fmt of ["{commits}", "{note} / {commits}", "{ticket}: {commits}"]) {
    const [out] = await run([coding("e1", "09:00", "10:00", { note: "my note" })], { note_format: fmt, repos: [{ path: r.dir }] });
    assert.ok(out.note.text.includes("ABC-1"), `${fmt} -> ${out.note.text}`);
  }
});

test("{branch} placeholder: branch name without prefix and leading ticket, dashes as spaces", async () => {
  const r = makeRepo();
  r.branch("08:05", "feature/123-new-slider");
  r.commit("08:10", "Add markup");
  const fmt = (note_format) => run([coding()], { note_format, ticket_prefix: "ABC", repos: [{ path: r.dir }] }).then((o) => o[0].note.text);
  assert.equal(await fmt("{ticket} {branch}"), "ABC-123 new slider");
  assert.equal(await fmt("{ticket}: {branch} - {commits}"), "ABC-123: new slider - Add markup");
  const r2 = makeRepo();
  r2.commit("08:10", "Work on main");
  const [m] = await run([coding()], { note_format: "{branch} / {commits}", repos: [{ path: r2.dir }] });
  assert.equal(m.note.text, "Work on main", "no branch on main: placeholder is empty");
});

test("branch checked out before the entry, no commit yet: the branch still becomes the booking", async () => {
  const r = makeRepo();
  r.branch("07:00", "feature/ABC-9-review");
  const [out] = await run([coding()], { repos: [{ path: r.dir }] });
  assert.equal(out.note.text, "ABC-9");
});
