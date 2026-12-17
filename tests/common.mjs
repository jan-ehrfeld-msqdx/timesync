// Shared test helpers (no dependencies; run everything with:  node --test)
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const TZ = "Europe/Berlin";
export const mkdtemp = (name) => mkdtempSync(join(tmpdir(), `timesync-${name}-`));

// an entry in the common shape; times are LOCAL (Berlin, winter = UTC+1) for readability
export function entry(id, activity, from, to, { note = "", tags = [], day = "2026-12-16" } = {}) {
  const utc = (hhmm) => {
    const [h, m] = hhmm.split(":").map(Number);
    return `${day}T${String(h - 1).padStart(2, "0")}:${String(m).padStart(2, "0")}:00.000`;
  };
  return {
    id, activity: { name: activity },
    duration: { startedAt: utc(from), stoppedAt: utc(to) },
    note: { text: note, tags: tags.map((t, i) => ({ id: i + 1, key: t.toLowerCase(), label: t })), mentions: [] },
  };
}

// minimal config for buildPayload / buildAttendance tests
export const baseConfig = (extra = {}) => ({
  timezone: TZ,
  round_to_hours: 0.25,
  attendance: { enabled: true, round_minutes: 15, min_pause_minutes: 10, break_activity_names: ["break"],
    minimum_break_minutes: 30, default_break_start: "12:00", gaps_count_as_break: true },
  defaults: { employee: 721, service: 6, employeeFunction: 6, level: 6, rate: 38, pending: false, subsidiary: 1 },
  fallback: { project: 18, phase: 305 },
  projects: {
    Acme: { project: 369, phases: { Appointments: "Abstimmungen", "*": "Technische Umsetzung" },
      labels: { Appointments: "Termin", Coding: "Entwicklung" } },
    Beta: { project: 412, phases: { "*": "Meetings" }, fields: { rate: 45 } },
  },
  ...extra,
});

export const teamboxCtx = () => ({
  phases: new Map([
    [369, [{ id: 1, name: "Abstimmungen", active: true, project: 369 }, { id: 2, name: "Technische Umsetzung", active: true, project: 369 }]],
    [412, [{ id: 3, name: "Meetings", active: true, project: 412 }]],
  ]),
  names: new Map([[369, "Acme"], [412, "Beta"]]),
});

// a throw-away git repo; commits are made with explicit dates
export function makeRepo(email = "me@example.com") {
  const dir = mkdtemp("repo");
  const run = (args, date) => execFileSync("git", args, {
    cwd: dir, stdio: "pipe",
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
  run(["init", "-q", "-b", "main"], "2026-12-16T05:00:00Z");
  run(["config", "user.email", email], "2026-12-16T05:00:00Z");
  run(["config", "user.name", "Me"], "2026-12-16T05:00:00Z");
  run(["commit", "-q", "--allow-empty", "-m", "init"], "2026-12-16T05:00:00Z");
  return {
    dir,
    commit: (utcHhmm, msg, { email: e } = {}) => {
      const date = `2026-12-16T${utcHhmm}:00Z`;
      if (e) run(["-c", `user.email=${e}`, "commit", "-q", "--allow-empty", "-m", msg], date);
      else run(["commit", "-q", "--allow-empty", "-m", msg], date);
    },
    // new branch from main, checked out at the given (UTC) time; the reflog records that time
    branch: (utcHhmm, name) => {
      const date = `2026-12-16T${utcHhmm}:00Z`;
      run(["checkout", "-q", "main"], date);
      run(["checkout", "-q", "-b", name], date);
    },
  };
}
export const writeJson = (path, obj) => writeFileSync(path, JSON.stringify(obj, null, 2));
