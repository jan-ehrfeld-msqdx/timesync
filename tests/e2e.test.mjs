// End-to-end: runs sync.mjs against a small fake Teambox server on localhost.
// Nothing real is contacted and no token is needed.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, writeJson } from "./common.mjs";

const SYNC = join(dirname(fileURLToPath(import.meta.url)), "..", "sync.mjs");

function fakeTeambox({ closed = false, existingPeriods = [] } = {}) {
  const log = [];
  let nextId = 1000;
  const entries = new Map();
  const attendance = { id: 380085, employee: 721, date: "2026-12-16", periods: existingPeriods, isClosed: closed, isEditable: !closed };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const json = body ? JSON.parse(body) : undefined;
      log.push({ method: req.method, path: url.pathname, query: url.search, body: json, auth: req.headers.authorization });
      const send = (obj, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (url.pathname === "/api/0/phase") return send([{ id: 77, name: "Technische Umsetzung", active: true, project: 369 }]);
      if (url.pathname === "/api/0/project/369") return send({ id: 369, name: "Acme" });
      if (url.pathname === "/api/0/attendancetime" && req.method === "GET") return send([attendance]);
      if (url.pathname.startsWith("/api/0/attendancetime/") && req.method === "PUT") { Object.assign(attendance, json); return send({ success: true, id: attendance.id }); }
      if (url.pathname === "/api/0/timeentry" && req.method === "POST") { const id = nextId++; entries.set(id, json); return send({ success: true, id }); }
      const m = url.pathname.match(/^\/api\/0\/timeentry\/(\d+)$/);
      if (m && req.method === "PUT") { entries.set(Number(m[1]), json); return send({ success: true, id: Number(m[1]) }); }
      if (m && req.method === "DELETE") { entries.delete(Number(m[1])); return send({ success: true }); }
      send({ error: `unexpected ${req.method} ${url.pathname}` }, 404);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, log, entries, attendance, url: `http://127.0.0.1:${server.address().port}` })));
}

function setup(teamboxUrl, csvLines) {
  const dir = mkdtemp("e2e");
  writeFileSync(join(dir, "export.csv"), ["Category,Note,Tags,Start,End", ...csvLines].join("\n"));
  const config = {
    source: { type: "csv", file: join(dir, "export.csv"),
      columns: { activity: "Category", note: "Note", tags: "Tags", start: "Start", end: "End" } },
    teambox_base_url: teamboxUrl,
    timezone: "Europe/Berlin",
    round_to_hours: 0.25,
    attendance: { enabled: true, minimum_break_minutes: 30, break_activity_names: ["break"] },
    defaults: { employee: 721, service: 6, employeeFunction: 6, level: 6, rate: 38, pending: false, subsidiary: 1 },
    projects: { Acme: { project: 369, phases: { "*": "Technische Umsetzung" }, labels: { Coding: "Entwicklung" } } },
    fallback: { project: 18, phase: 305 },
  };
  writeJson(join(dir, "config.json"), config);
  return { dir };
}
// CSV is read in local time (Berlin)
const ROWS = [
  "Coding,Fix importer,Acme,2026-12-16 09:00,2026-12-16 12:00",
  "Coding,Tests,Acme,2026-12-16 13:00,2026-12-16 16:00",
];
// sync.mjs runs as an ASYNC child process: the fake Teambox lives in this process and must stay responsive
async function sync(t, ...args) {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve) => {
    let o = "";
    const p = spawn(process.execPath, [SYNC, "--config", join(t.dir, "config.json"), "--state", join(t.dir, "sent.json"), "--date", "2026-12-16", ...args],
      { env: { ...process.env, TEAMBOX_TOKEN: "test-token" }, cwd: t.dir });
    p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (o += d));
    p.on("close", (status) => resolve({ out: o, status }));
  });
}

test("dry run writes nothing", async () => {
  const tb = await fakeTeambox();
  try {
    const t = setup(tb.url, ROWS);
    const { out } = await sync(t, "--dry-run");
    assert.match(out, /DRY-RUN/);
    assert.equal(tb.entries.size, 0);
    assert.ok(!tb.log.some((l) => ["POST", "PUT", "DELETE"].includes(l.method)), "no write requests");
    assert.ok(!existsSync(join(t.dir, "sent.json")));
  } finally { tb.server.close(); }
});

test("creates entries and attendance; a second run changes nothing; edits update, removals delete", async () => {
  const tb = await fakeTeambox();
  try {
    const t = setup(tb.url, ROWS);
    let r = await sync(t);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /2 created/);
    assert.equal(tb.entries.size, 2);
    const [a, b] = [...tb.entries.values()];
    assert.equal(a.project, 369); assert.equal(a.phase, 77); assert.equal(a.hours, 3);
    assert.equal(a.description, "Entwicklung: Fix importer");
    assert.equal(a.rate, 38); assert.equal(a.pending, false);
    for (const k of ["closed", "isClosed", "closedOn"]) assert.ok(!(k in a));
    assert.equal(tb.attendance.periods.length, 3, "work, pause, work");
    assert.ok(tb.log.every((l) => l.auth === "Bearer test-token"));

    r = await sync(t);
    assert.match(r.out, /0 created, 0 updated, 0 deleted, 2 unchanged/);

    // change the note of one entry (the csv id is derived from the row, so it counts as a new row: the old one is deleted)
    writeFileSync(join(t.dir, "export.csv"), ["Category,Note,Tags,Start,End", ROWS[0], "Coding,Tests and docs,Acme,2026-12-16 13:00,2026-12-16 16:00"].join("\n"));
    r = await sync(t);
    assert.match(r.out, /1 created, 0 updated, 1 deleted, 1 unchanged/);
    assert.equal(tb.entries.size, 2);

    // --no-delete keeps orphans
    writeFileSync(join(t.dir, "export.csv"), ["Category,Note,Tags,Start,End", ROWS[0]].join("\n"));
    r = await sync(t, "--no-delete");
    assert.equal(tb.entries.size, 2, "nothing deleted with --no-delete");
  } finally { tb.server.close(); }
});

test("a closed day in Teambox is never touched", async () => {
  const tb = await fakeTeambox({ closed: true });
  try {
    const t = setup(tb.url, ROWS);
    const r = await sync(t);
    assert.match(r.out, /closed in Teambox, nothing was changed/);
    assert.ok(!tb.log.some((l) => ["POST", "PUT", "DELETE"].includes(l.method)), "no write requests at all");
  } finally { tb.server.close(); }
});

test("attendance that was filled in by hand is left alone unless --overwrite-attendance", async () => {
  const manual = [{ start: "8:00", end: "17:00", isPause: false }];
  const tb = await fakeTeambox({ existingPeriods: manual });
  try {
    const t = setup(tb.url, ROWS);
    let r = await sync(t);
    assert.match(r.out, /left untouched/);
    assert.deepEqual(tb.attendance.periods, manual);
    r = await sync(t, "--overwrite-attendance");
    assert.notDeepEqual(tb.attendance.periods, manual);
  } finally { tb.server.close(); }
});

test("only entries listed in sent.json are ever deleted", async () => {
  const tb = await fakeTeambox();
  try {
    const t = setup(tb.url, ROWS);
    await sync(t);
    const handBooked = 5555; // an entry the user booked by hand: never in sent.json
    tb.entries.set(handBooked, { hand: true });
    writeFileSync(join(t.dir, "export.csv"), "Category,Note,Tags,Start,End\n");
    await sync(t);
    assert.ok(tb.entries.has(handBooked), "hand-booked entry survives");
    assert.ok(!tb.log.some((l) => l.method === "DELETE" && l.path.endsWith(`/${handBooked}`)));
  } finally { tb.server.close(); }
});

test("--help works without a token or config", () => {
  const r = spawnSync(process.execPath, [SYNC, "--help"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /--dry-run/);
});
