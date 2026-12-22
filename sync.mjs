#!/usr/bin/env node
/**
 * Sync finished time entries from a source (default: CSV file) into Teambox (one Teambox entry per entry).
 * Needs Node 18+ (built-in fetch). No npm packages required.
 *
 * Secrets come from environment variables (never from files):
 *   TEAMBOX_TOKEN (plus whatever the chosen source plug-in needs)
 *
 * Usage:
 *   node sync.mjs --list-activities     show the activity (category) names of the source (for config.json)
 *   node sync.mjs --dry-run             show what would be sent for today, send nothing
 *   node sync.mjs --limit 1             really send only the first entry (first test)
 *   node sync.mjs                       sync today
 *   node sync.mjs --date 2026-12-16     sync a specific day
 */
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

function die(msg) {
  console.error(msg);
  process.exit(1);
}

// Optional: read KEY=value lines from a ".env" file next to this script.
// Real environment variables win; the file only fills in what is missing.
function loadDotEnv() {
  const f = join(HERE, ".env");
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    let v = m[2];
    if (/^(".*"|'.*')$/.test(v)) v = v.slice(1, -1);
    if (!process.env[m[1]]) process.env[m[1]] = v;
  }
}

function needEnv(name) {
  const v = process.env[name];
  if (!v) die(`Missing ${name}: set it as an environment variable or put ${name}=... in a .env file next to sync.mjs`);
  return v;
}

async function http(method, url, headers = {}, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
  } catch (e) {
    die(`Could not reach ${url}: ${e.message}`);
  }
  const text = await res.text();
  if (!res.ok) die(`HTTP ${res.status} from ${url}\n${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : {};
}

// Never close a day from here: closing is done manually in Teambox as a final check.
const FORBIDDEN_KEYS = ["closed", "isClosed", "closedOn"];
function stripForbidden(obj) {
  const out = { ...obj };
  for (const k of FORBIDDEN_KEYS) delete out[k];
  return out;
}

// ---- time zone helpers (no libraries) ----
const pad = (n) => String(n).padStart(2, "0");

function ymdInZone(date, tz) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(date);
  return parts; // YYYY-MM-DD
}

function zoneOffsetMs(date, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(date).map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

// UTC instant of local midnight (start of day) in the zone
function startOfDayUtc(ymd, tz) {
  const [y, m, d] = ymd.split("-").map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d));
  let utc = new Date(guess.getTime() - zoneOffsetMs(guess, tz));
  utc = new Date(guess.getTime() - zoneOffsetMs(utc, tz)); // refine around DST changes
  return utc;
}

function addDays(ymd, n) {
  const [y, m, d] = ymd.split("-").map(Number);
  const x = new Date(Date.UTC(y, m - 1, d + n));
  return `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}`;
}

// --date value -> list of days: 2026-12-16, today, yesterday, this week, last week
export function resolveDays(spec, tz) {
  const today = ymdInZone(new Date(), tz);
  const k = String(spec ?? "today").trim().toLowerCase().replace(/[\s_]+/g, "-");
  const monday = (ymd) => addDays(ymd, -((new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7));
  const range = (from, to) => {
    const out = [];
    for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
    return out;
  };
  if (k === "today") return [today];
  if (k === "yesterday") return [addDays(today, -1)];
  if (k === "this-week") return range(monday(today), today);
  if (k === "last-week") {
    const m = addDays(monday(today), -7);
    return range(m, addDays(m, 6));
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(k)) return [k];
  die(`Unknown --date "${spec}". Use YYYY-MM-DD, today, yesterday, "this week" or "last week".`);
}

function nextYmd(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const n = new Date(Date.UTC(y, m - 1, d + 1));
  return `${n.getUTCFullYear()}-${pad(n.getUTCMonth() + 1)}-${pad(n.getUTCDate())}`;
}

// Source entries use UTC timestamps like 2026-12-16T08:30:00.000
const parseTs = (s) => new Date(s.endsWith("Z") ? s : s + "Z");
const fmtTs = (d) => d.toISOString().slice(0, 23);


const norm = (s) => String(s ?? "").trim().replace(/^#/, "").toLowerCase();

// Teambox list responses: a bare array, or an array inside a wrapper object
function listOf(res) {
  if (Array.isArray(res)) return res;
  return [res?.data, res?.result, res?.results, res?.items, ...Object.values(res ?? {})].find(Array.isArray) ?? [];
}

// Like http(), but returns null instead of exiting when the request fails
async function httpSoft(url, headers) {
  try {
    const r = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(30000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// Look up the phases (and the name) of every project that today's entries refer to via client tags
async function loadTeamboxContext(base, auth, cfg, entries) {
  const ctx = { phases: new Map(), names: new Map() };
  if (!cfg.projects) return ctx;
  const byTag = new Map(Object.entries(cfg.projects).map(([k, v]) => [norm(k), v]));
  const ids = new Set();
  for (const e of entries) {
    for (const t of e.note?.tags ?? []) {
      const p = byTag.get(norm(t.label)) ?? byTag.get(norm(t.key));
      if (p?.project) ids.add(p.project);
    }
  }
  for (const id of ids) {
    // only active phases can be booked on; also guards against a filter that returns other projects
    const all = listOf(await http("GET", `${base}/api/0/phase?project=${id}`, auth));
    ctx.phases.set(id, all.filter((ph) => ph.active !== false && (ph.project === undefined || ph.project === id)));
    let proj = await httpSoft(`${base}/api/0/project/${id}`, auth);
    if (Array.isArray(proj)) proj = proj[0];
    proj = proj?.data ?? proj?.result ?? proj;
    const name = proj?.name ?? proj?.title;
    if (name) ctx.names.set(id, name);
    else console.log(`WARNING: could not read project ${id} from Teambox (wrong ID in config?)`);
  }
  return ctx;
}

// Find an item (phase, work package) by name; a number is taken as the id itself
function resolveNamed(spec, items, what, projectId, preferPhase) {
  if (typeof spec === "number") return { id: spec };
  const nameOf = (p) => p.name ?? p.title ?? p.label ?? "";
  const want = norm(spec);
  let hit = items.filter((p) => norm(nameOf(p)) === want);
  if (!hit.length) hit = items.filter((p) => norm(nameOf(p)).includes(want));
  if (hit.length > 1 && preferPhase !== undefined) {
    const inPhase = hit.filter((p) => p.phase === preferPhase);
    if (inPhase.length) hit = inPhase;
  }
  if (hit.length === 1) return { id: hit[0].id, name: nameOf(hit[0]) };
  return {
    problem: hit.length
      ? `${what} '${spec}' is ambiguous in project ${projectId}: ${hit.map(nameOf).join(", ")}`
      : `no ${what} '${spec}' in project ${projectId} (available: ${items.map(nameOf).join(", ") || "none"})`,
  };
}
const resolvePhase = (spec, projectId, ctx) => resolveNamed(spec, ctx?.phases.get(projectId) ?? [], "phase", projectId);

// Client tag -> project, activity -> phase (by name), otherwise the fallback project
function route(entry, cfg, ctx) {
  const activity = entry.activity.name;
  const byTag = new Map(Object.entries(cfg.projects).map(([k, v]) => [norm(k), [k, v]]));
  const found = (entry.note?.tags ?? []).flatMap((t) => [norm(t.label), norm(t.key)]).map((t) => byTag.get(t)).find(Boolean);
  if (found) {
    const [tag, p] = found;
    const rules = p.phases ?? {};
    const key = Object.keys(rules).find((k) => norm(k) === norm(activity)) ?? (rules["*"] !== undefined ? "*" : undefined);
    if (key === undefined) {
      return { problem: `client '${tag}': no phase rule for activity '${activity}' (add it, or a "*" rule, under projects.${tag}.phases)` };
    }
    const ph = resolvePhase(rules[key], p.project, ctx);
    if (ph.problem) return { problem: `client '${tag}': ${ph.problem}` };
    const pname = ctx?.names.get(p.project);
    return {
      project: p.project, phase: ph.id, labels: p.labels, fields: p.fields,
      info: `tag '${tag}' -> project ${p.project}${pname ? ` (${pname})` : ""}, phase ${ph.name ? `'${ph.name}' ` : ""}${ph.id} via '${key}'`,
    };
  }
  const fb = cfg.fallback;
  if (fb?.project && fb?.phase) {
    return { project: fb.project, phase: fb.phase, labels: fb.labels, fields: fb.fields, info: `no client tag matched -> fallback project ${fb.project}, phase ${fb.phase}` };
  }
  return { problem: "no client tag matched and no \"fallback\" is configured" };
}

const lookup = (map, key) => {
  if (!map) return undefined;
  const k = Object.keys(map).find((x) => norm(x) === norm(key));
  return k === undefined ? undefined : map[k];
};

function roundedHours(entry, cfg) {
  const hours = (parseTs(entry.duration.stoppedAt) - parseTs(entry.duration.startedAt)) / 3600000;
  const step = cfg.round_to_hours ?? 0;
  return Math.round((step ? Math.max(step, Math.round(hours / step) * step) : hours) * 100) / 100;
}

export function buildPayload(entry, cfg, tz, ctx) {
  const activity = entry.activity.name;
  const tagNames = (entry.note?.tags ?? []).flatMap((t) => [norm(t.label), norm(t.key)]);

  // activities that are not tracked, unless one of the listed tags is on the entry
  const skipRule = lookup(cfg.skip_activities, activity);
  if (skipRule) {
    const allowed = (skipRule.unless_tags ?? []).map(norm);
    if (!tagNames.some((t) => allowed.includes(t))) {
      const hint = allowed.length ? ` (only booked with tag ${allowed.map((t) => `'${t}'`).join(" or ")})` : "";
      return { skipped: `activity '${activity}' is not tracked${hint}` };
    }
  }

  let target;
  if (cfg.projects) {
    target = route(entry, cfg, ctx);
    if (target.problem) return { problem: target.problem };
  } else {
    // older config style: activity_map { activity: { project, phase } }
    const mapping = cfg.activity_map?.[activity];
    if (!mapping) return { problem: `no mapping for activity '${activity}'` };
    target = { ...mapping, info: "activity_map" };
  }

  const started = parseTs(entry.duration.startedAt);
  // v4 notes embed tag/mention markers like <{{|t|123|}}>: mentions become their label,
  // client tags (the ones that select a project) are dropped, other tags keep their label
  const clientKeys = new Set(Object.keys(cfg.projects ?? {}).map(norm));
  const tagsById = new Map((entry.note?.tags ?? []).map((x) => [String(x.id), x]));
  const mentionsById = new Map((entry.note?.mentions ?? []).map((x) => [String(x.id), x]));
  const note = (entry.note?.text ?? "")
    .replace(/<\{\{\|([tm])\|(\d+)\|\}\}>/g, (_, kind, id) => {
      const x = (kind === "t" ? tagsById : mentionsById).get(id);
      if (!x) return "";
      if (kind === "t" && (clientKeys.has(norm(x.label)) || clientKeys.has(norm(x.key)))) return "";
      return x.label ?? x.key ?? "";
    })
    .replace(/\s+/g, " ")
    .trim();

  // description = localised activity label (per project) + your note
  const { info, labels, fields, ...ids } = target;
  const label = lookup(labels, activity) ?? lookup(cfg.labels, activity) ?? activity;
  const fmt = cfg.description_format ?? "{label}: {note}";
  // an empty label ("Internal": "") leaves the label out and uses just the note
  // git-enriched entries carry their own full description (ticket, branch, commits): no activity label
  const description = (label === "" || (entry._noLabel && note) ? note : note ? fmt.replace("{label}", label).replace("{note}", note) : label).trim()
    || label || activity;

  return {
    info: entry._info ? `${target.info}; ${entry._info}` : target.info,
    payload: {
      ...(cfg.defaults ?? {}),
      ...ids,
      ...(fields ?? {}), // extra per-project fields, e.g. the hourly "rate"
      date: ymdInZone(started, tz),
      hours: roundedHours(entry, cfg),
      description,
    },
  };
}

// "H:mm" in the zone, like Teambox shows ("8:00", "12:30")
function hm(date, tz) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", hour: "numeric", minute: "2-digit",
    }).formatToParts(date).map((x) => [x.type, x.value]),
  );
  return `${Number(p.hour)}:${p.minute}`;
}

const isBreak = (e, cfg) =>
  (cfg.attendance?.break_activity_names ?? ["break"])
    .map((n) => n.toLowerCase())
    .includes(String(e.activity?.name ?? "").toLowerCase());

/**
 * Derive one attendance record for the day from ALL finished entries.
 * - entries of a break activity ("break") are pauses
 * - gaps >= min_pause_minutes between entries are pauses too
 * - the day always books at least minimum_break_minutes of break: if less is there,
 *   the shortfall is added as pause time and the day starts earlier by that amount
 *   (worked hours and the end of the day stay the same)
 * - minWorkedHours (sum of the bookings): if the worked time is less, the last work block is extended
 *   (or a work block appended) so attendance is never below the booked hours
 */
export function buildAttendance(entries, cfg, tz, ymd, minWorkedHours = 0) {
  const att = cfg.attendance;
  if (!att?.enabled) return { problem: "attendance disabled in config" };
  const MIN = 60000;
  const dayStart = startOfDayUtc(ymd, tz).getTime();
  const dayEnd = startOfDayUtc(nextYmd(ymd), tz).getTime() - MIN;
  const minGap = (att.min_pause_minutes ?? 10) * MIN;
  const requiredBreak = (att.minimum_break_minutes ?? 30) * MIN;
  const gapsCount = att.gaps_count_as_break ?? true;

  // snap to the booking grid (default 15 min), measured from local midnight
  const step = (att.round_minutes ?? 15) * MIN;
  const snap = (ms) => {
    const r = step ? dayStart + Math.round((ms - dayStart) / step) * step : ms;
    return Math.min(dayEnd, Math.max(dayStart, r));
  };

  const spans = entries
    .filter((e) => e.duration?.startedAt && e.duration?.stoppedAt)
    .map((e) => ({
      s: snap(parseTs(e.duration.startedAt).getTime()),
      t: snap(parseTs(e.duration.stoppedAt).getTime()),
      pause: isBreak(e, cfg),
      explicit: isBreak(e, cfg),
    }))
    .filter((x) => x.t > x.s)
    .sort((a, b) => a.s - b.s);
  if (!spans.length) return { problem: "no finished entries for this day" };

  // 1) build segments; small gaps are absorbed, big gaps become pauses
  const segs = [{ ...spans[0] }];
  for (const x of spans.slice(1)) {
    const last = segs[segs.length - 1];
    const gap = x.s - last.t;
    if (gap >= minGap) segs.push({ s: last.t, t: x.s, pause: true, explicit: false });
    else if (gap > 0) last.t = x.s;
    segs.push({ ...x });
  }
  // merge neighbours of the same kind
  const blocks = [];
  for (const g of segs) {
    const last = blocks[blocks.length - 1];
    if (last && last.pause === g.pause) {
      last.t = Math.max(last.t, g.t);
      last.explicit = last.explicit || g.explicit;
    } else blocks.push({ ...g });
  }

  // 2) top up to the minimum break
  const counted = blocks
    .filter((b) => b.pause && (gapsCount || b.explicit))
    .reduce((n, b) => n + (b.t - b.s), 0);
  let shortfall = Math.max(0, requiredBreak - counted);
  // the added break time goes in front of the day: everything before the break moves earlier,
  // everything after it keeps its time, so the day never ends later than the last entry
  const shiftBefore = (to, by) => { for (let i = 0; i < to; i++) { blocks[i].s -= by; blocks[i].t -= by; } };
  if (shortfall > 0) {
    const pi = blocks.findIndex((b) => b.pause);
    if (pi >= 0) {
      shiftBefore(pi, shortfall);
      blocks[pi].s -= shortfall;
    } else {
      const [h, m] = (att.default_break_start ?? "12:00").split(":").map(Number);
      const at = dayStart + (h * 60 + m) * MIN;
      const wi = blocks.findIndex((b) => b.s < at && at < b.t);
      // a day that is still running before 13:00 gets no default break (it could end with the break)
      const noBreakYet = blocks[blocks.length - 1].t < dayStart + 13 * 60 * MIN;
      if (noBreakYet) {
        shortfall = 0;
      } else if (wi >= 0) {
        const w = blocks[wi];
        shiftBefore(wi, shortfall);
        blocks.splice(wi, 1,
          { s: w.s - shortfall, t: at - shortfall, pause: false },
          { s: at - shortfall, t: at, pause: true },
          { s: at, t: w.t, pause: false });
      } else {
        const end = blocks[blocks.length - 1].t;
        blocks.push({ s: end, t: end + shortfall, pause: true });
      }
    }
  }

  // 3) attendance must never be less than the booked hours: extend the end of the day by the difference
  const workedMs = () => blocks.filter((b) => !b.pause).reduce((n, b) => n + (b.t - b.s), 0);
  const missing = Math.round(minWorkedHours * 3600000 - workedMs());
  let extended = 0;
  if (missing > MIN / 2) {
    // add the time before the first block, so the day never runs past its real end
    const first = blocks[0];
    const room = Math.max(0, first.s - dayStart);
    const before = Math.min(missing, room);
    if (before > 0) {
      if (first.pause) blocks.unshift({ s: first.s - before, t: first.s, pause: false });
      else first.s -= before;
    }
    const rest = missing - before;
    if (rest > 0) {
      const last = blocks[blocks.length - 1];
      if (last.pause) blocks.push({ s: last.t, t: last.t + rest, pause: false });
      else last.t += rest;
    }
    extended = Math.round(missing / MIN);
  }

  const periods = blocks.map((b) => ({
    start: hm(new Date(b.s), tz),
    end: hm(new Date(b.t), tz),
    isPause: b.pause,
  }));
  const worked = blocks.filter((b) => !b.pause).reduce((n, b) => n + (b.t - b.s), 0) / 3600000;
  const added = Math.round(shortfall / MIN);
  return {
    payload: { employee: cfg.defaults?.employee, date: ymd, periods },
    worked,
    summary: `${Math.round(worked * 100) / 100}h worked, ${periods.length} periods` +
      (added ? `, +${added} min break added` : "") +
      (extended ? `, +${extended} min work added to cover the bookings` : ""),
  };
}

// Booked project hours (rounded, mapped activities) and time of activities skipped on purpose
function bookedTotals(entries, cfg, tz, ctx) {
  let booked = 0;
  let notTracked = 0; // time of activities skipped on purpose (skip_activities)
  for (const e of entries) {
    if (isBreak(e, cfg) || !e.duration?.stoppedAt) continue;
    const { payload, skipped } = buildPayload(e, cfg, tz, ctx);
    if (payload) booked += payload.hours;
    else if (skipped) notTracked += roundedHours(e, cfg);
  }
  return { booked, notTracked };
}

// Compare booked project hours with attendance worked hours
function warnIfDifferent(totals, worked, cfg) {
  if (worked === undefined) return;
  const { booked, notTracked } = totals;
  const diff = Math.round((worked - notTracked - booked) * 100) / 100;
  const limit = cfg.warn_difference_hours ?? 0.25;
  if (Math.abs(diff) >= limit) {
    console.log(
      `WARNING: attendance shows ${worked}h worked but project bookings add up to ${booked}h` +
      (notTracked ? ` (plus ${notTracked}h deliberately not tracked)` : "") +
      ` (difference ${diff > 0 ? "+" : ""}${diff}h; rounding and/or entries that could not be routed).`);
  }
}

// Same content -> same string, whatever the key order (used to detect changes)
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

// Find the id of the created record in a Teambox response (shape not documented: look around)
function extractId(res) {
  const queue = [res];
  for (let i = 0; i < queue.length && i < 50; i++) {
    const o = queue[i];
    if (!o || typeof o !== "object") continue;
    if (!Array.isArray(o) && Number.isInteger(o.id)) return o.id;
    for (const [k, v] of Object.entries(o)) {
      if (k !== "metadata" && v && typeof v === "object") queue.push(v);
    }
  }
  return undefined;
}

// Teambox creates an (often empty) attendance record per day, so look for it first.
async function findAttendance(base, auth, day, employee) {
  const res = await http("GET", `${base}/api/0/attendancetime?date=${day}`, auth);
  const list = listOf(res);
  return list.find((a) => a.date === day && (employee === undefined || a.employee === employee));
}

async function syncAttendance({ base, token, day, payload, summary, cfg, args, sent, key, ours }) {
  const auth = token ? { Authorization: `Bearer ${token}` } : null;
  if (!auth && args.dryRun) {
    console.log(`DRY-RUN attendance (${summary}): no TEAMBOX_TOKEN set, cannot check for an existing record`,
      JSON.stringify(payload));
    return;
  }
  const existing = await findAttendance(base, auth, day, payload.employee);
  let method = "POST";
  let url = `${base}/api/0/attendancetime`;
  if (existing) {
    if (existing.isClosed || existing.closed || existing.mayEdit === false || existing.isEditable === false) {
      console.log(`Attendance ${day}: record ${existing.id} is closed or not editable, left untouched`);
      return;
    }
    if (existing.periods?.length && !args.overwriteAttendance && !ours) {
      console.log(`Attendance ${day}: record ${existing.id} already has ${existing.periods.length} periods, ` +
        `left untouched (not written by this script; use --overwrite-attendance to replace them)`);
      return;
    }
    method = cfg.attendance?.update_method ?? "PUT";
    url += `/${existing.id}`;
  }
  if (args.dryRun) {
    console.log(`DRY-RUN would ${method} ${url.replace(base, "")} (${summary})`, JSON.stringify(payload));
    return;
  }
  const res = await http(method, url, auth, stripForbidden(payload));
  if (res.success === false) die(`Teambox rejected attendance: ${JSON.stringify(res)}`);
  sent[key] = { payload, response: res };
  writeFileSync(args.state, JSON.stringify(sent, null, 2));
  console.log(`Attendance ${day} ${existing ? "updated" : "created"} (${summary})`);
}

// ===================================================================================
// Sources: where the time entries come from. Chosen with "source" in config.json.
// A source is a plug-in file in the "sources" folder (timeular.mjs, csv.mjs, or your own),
// or any file via { "type": "module", "path": "./my-source.mjs" }. A plug-in exports
//   async function fetchEntries({ day, tz, from, to, source, args, helpers })
//   async function listActivities({ source, tz, args, helpers })        (optional)
// Rule: ALL settings of a source (API address, file, columns, ...) live inside its "source"
// block in config.json. A plug-in reads nothing else from the config.
// and returns entries in ONE common shape (this is what the rest of the script uses):
//   { id, activity: { name }, duration: { startedAt, stoppedAt },     // UTC, "2026-12-16T08:00:00.000"
//     note: { text, tags: [{ id, key, label }], mentions: [] } }
// "activity" is the category of an entry; "tags" (e.g. client names) select the project.
// ===================================================================================

// local wall-clock time in a time zone -> UTC Date
function zonedToUtc(ymd, h, mi, sec, tz) {
  const [y, m, d] = ymd.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi, sec);
  const first = guess - zoneOffsetMs(new Date(guess), tz);
  return new Date(guess - zoneOffsetMs(new Date(first), tz));
}

export const HELPERS = { http, die, needEnv, pad, fmtTs, parseTs, zonedToUtc, startOfDayUtc, nextYmd, ymdInZone };

async function makeSource(cfg, args) {
  if (cfg.timeular_base_url) {
    die('"timeular_base_url" is no longer read: the settings of a source belong inside its "source" block.\n' +
        `Replace it with:  "source": { "type": "timeular", "base_url": "${cfg.timeular_base_url}" }`);
  }
  const srcCfg = typeof cfg.source === "string" ? { type: cfg.source } : (cfg.source ?? { type: "csv" });
  let type = String(srcCfg.type ?? "csv").toLowerCase();
  if (type === "early") type = "timeular";
  const dir = join(HERE, "sources");
  let file;
  if (type === "module") {
    if (!srcCfg.path) die('source type "module" needs "path" (a .mjs file, relative to sync.mjs)');
    file = resolve(HERE, srcCfg.path);
  } else {
    file = join(dir, `${type}.mjs`);
    if (!/^[a-z0-9_-]+$/.test(type) || !existsSync(file)) {
      const known = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".mjs")).map((f) => f.slice(0, -4)) : [];
      die(`Unknown source "${srcCfg.type}". Available in the sources folder: ${known.join(", ") || "none"}`);
    }
  }
  if (!existsSync(file)) die(`Source file not found: ${file}`);
  const mod = await import(pathToFileURL(file).href);
  if (typeof mod.fetchEntries !== "function") die(`${file} must export an async function fetchEntries()`);
  const base = { source: srcCfg, args, helpers: HELPERS }; // plug-ins get only their own block

  return {
    async fetch(day, tz) {
      const from = startOfDayUtc(day, tz);
      const to = startOfDayUtc(nextYmd(day), tz);
      return (await mod.fetchEntries({ ...base, day, tz, from, to })) ?? [];
    },
    async activities() {
      return typeof mod.listActivities === "function" ? mod.listActivities({ ...base, tz: cfg.timezone ?? "Europe/Berlin" }) : [];
    },
  };
}

// ===================================================================================
// Enrichers: optional steps that add detail to the entries after they were read (e.g. from git).
// Listed in config.json as  "enrich": [ { "type": "git", ... } ]  and loaded from the
// "enrichers" folder (or { "type": "module", "path": "./x.mjs" }). An enricher exports
//   async function enrich({ entries, day, tz, from, to, settings, args, helpers })  -> entries
// and returns entries in the same common shape (it may replace one entry by several, with
// distinct stable ids). Rule: all of its settings live inside its own block ("settings").
// Attendance is always calculated from the ORIGINAL entries, never from enriched ones.
// ===================================================================================

// normalised client tag of an entry (the key under "projects" that its tags select), if any
function clientOf(entry, cfg) {
  const keys = new Set(Object.keys(cfg.projects ?? {}).map(norm));
  for (const t of entry.note?.tags ?? []) {
    for (const k of [norm(t.label), norm(t.key)]) if (keys.has(k)) return k;
  }
  return undefined;
}

async function enrichEntries(entries, { day, tz, cfg, args }) {
  if (args.noEnrich || !Array.isArray(cfg.enrich)) return entries;
  const from = startOfDayUtc(day, tz);
  const to = startOfDayUtc(nextYmd(day), tz);
  let out = entries;
  for (const block of cfg.enrich) {
    if (block.enabled === false) continue;
    const type = String(block.type ?? "").toLowerCase();
    let file;
    if (type === "module") {
      if (!block.path) die('enricher type "module" needs "path" (a .mjs file, relative to sync.mjs)');
      file = resolve(HERE, block.path);
    } else {
      const dir = join(HERE, "enrichers");
      file = join(dir, `${type}.mjs`);
      if (!/^[a-z0-9_-]+$/.test(type) || !existsSync(file)) {
        const known = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".mjs")).map((f) => f.slice(0, -4)) : [];
        die(`Unknown enricher "${block.type}". Available in the enrichers folder: ${known.join(", ") || "none"}`);
      }
    }
    if (!existsSync(file)) die(`Enricher file not found: ${file}`);
    const mod = await import(pathToFileURL(file).href);
    if (typeof mod.enrich !== "function") die(`${file} must export an async function enrich()`);
    out = (await mod.enrich({
      entries: out, day, tz, from, to, settings: block, args,
      helpers: { ...HELPERS, clientOf: (e) => clientOf(e, cfg) },
    })) ?? out;
  }
  return out;
}

const HELP = `Time entries -> Teambox sync

Usage:
  node sync.mjs [options]

What it does (for one day, default: today):
  - reads your time entries from the configured source (a CSV file by default)
  - optionally enriches them ("enrich" in config.json), e.g. with ticket numbers from git
  - books each entry as a Teambox time entry (rounded to the configured steps);
    the client tag picks the project, the activity picks the phase (see config.json)
  - books the day's attendance (work and pause periods, minimum break added);
    fills Teambox's existing empty record for the day, or creates one
  Pushing a day again updates it: changed entries are updated, new ones created, and entries
  this script booked earlier that no longer exist in the source are deleted (tracked in sent.json).
  A day that is closed in Teambox is never touched.
  It never closes a day in Teambox.

Options:
  --dry-run             Show what would be sent; send nothing
  --limit N             Send at most N time entries (good for a first test)
  --date VALUE          Day to sync instead of today: YYYY-MM-DD, yesterday, "this week" or
                        "last week" (Monday to Sunday; write last-week without quotes)
  --no-attendance       Only sync time entries, skip attendance
  --attendance-only     Only sync attendance, skip time entries
  --overwrite-attendance  Also replace attendance periods that were NOT written by this script
                        (periods this script wrote earlier are always updated)
  --no-delete           Do not delete Teambox entries whose source entry is gone
  --no-enrich           Skip the enrichers listed under "enrich" in config.json (e.g. git details)
  --list-activities     Print the activity (category) names of your source, for config.json, and exit
  --file FILE           Input file for the csv source (overrides source.file in config.json)
  --config FILE         Use another config file (default: config.json next to sync.mjs)
  --state FILE          Use another record of sent entries (default: sent.json)
  -h, --help            Show this help

Setup:
  Environment variables (or a .env file next to sync.mjs):
    TEAMBOX_TOKEN   (plus whatever the chosen source plug-in needs)
  Settings (source, Teambox address, client tag -> project, activity -> phase, rounding, breaks): config.json
  Input source ("source" in config.json): csv (default), or a plug-in from the sources folder.
  See README.md.

Examples:
  node sync.mjs --list-activities
  node sync.mjs --dry-run
  node sync.mjs --limit 1
  node sync.mjs --date yesterday
  node sync.mjs --date "last week" --dry-run
  node sync.mjs --date 2026-12-16
`;

function parseArgs(argv) {
  const a = { config: join(HERE, "config.json"), state: join(HERE, "sent.json") };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === "-h" || k === "--help") { console.log(HELP); process.exit(0); }
    else if (k === "--dry-run") a.dryRun = true;
    else if (k === "--list-activities") a.list = true;
    else if (k === "--no-attendance") a.noAttendance = true;
    else if (k === "--attendance-only") a.attendanceOnly = true;
    else if (k === "--overwrite-attendance") a.overwriteAttendance = true;
    else if (k === "--no-delete") a.noDelete = true;
    else if (k === "--file") a.file = argv[++i];
    else if (k === "--no-enrich") a.noEnrich = true;
    else if (k === "--date") a.date = argv[++i];
    else if (k === "--limit") a.limit = Number(argv[++i]);
    else if (k === "--config") a.config = argv[++i];
    else if (k === "--state") a.state = argv[++i];
    else die(`Unknown option ${k}\n\nRun "node sync.mjs --help" to see all options.`);
  }
  if (a.limit !== undefined && !(a.limit >= 0)) die("--limit needs a number");
  return a;
}

async function main() {
  loadDotEnv();
  const args = parseArgs(process.argv.slice(2));

  if (!existsSync(args.config)) die(`Config file not found: ${args.config}\nCopy config.example.json to config.json and fill it in.`);
  const cfg = JSON.parse(readFileSync(args.config, "utf8"));
  const src = await makeSource(cfg, args);

  if (args.list) {
    for (const name of await src.activities()) console.log(name);
    return;
  }

  const tz = cfg.timezone ?? "Europe/Berlin";
  const days = resolveDays(args.date, tz);
  const sent = existsSync(args.state) ? JSON.parse(readFileSync(args.state, "utf8")) : {};
  for (const day of days) {
    if (days.length > 1) console.log(`\n===== ${day} =====`);
    await runDay(day, { args, cfg, tz, sent, src });
  }
}

async function runDay(day, { args, cfg, tz, sent, src }) {
  const entries = await src.fetch(day, tz);
  const bookedBefore = Object.entries(sent).some(([k, v]) => v.payload?.date === day || k === `attendance:${day}`);
  if (!entries.length && !bookedBefore) {
    console.log(`${day}: no entries from the source`);
    return;
  }
  const base = cfg.teambox_base_url.replace(/\/+$/, "");
  const token = needEnv("TEAMBOX_TOKEN"); // also used (read-only) by --dry-run for lookups
  const auth = { Authorization: `Bearer ${token}` };
  const ctx = await loadTeamboxContext(base, auth, cfg, entries);

  // A day that is closed in Teambox is never touched.
  const dayRecord = await findAttendance(base, auth, day, cfg.defaults?.employee);
  if (dayRecord && (dayRecord.isClosed || dayRecord.closed)) {
    console.log(`${day}: closed in Teambox, nothing was changed`);
    return;
  }

  // entries to book: the original ones, or what the enrichers made of them (e.g. split per ticket)
  const bookEntries = await enrichEntries(entries, { day, tz, cfg, args });
  bookEntries.sort((a, b) => a.duration.startedAt.localeCompare(b.duration.startedAt));

  const save = () => writeFileSync(args.state, JSON.stringify(sent, null, 2));
  const stats = { created: 0, updated: 0, deleted: 0, unchanged: 0 };
  let actions = 0;
  let complete = true; // false when --limit stopped the loop early

  entries.sort((a, b) => a.duration.startedAt.localeCompare(b.duration.startedAt));
  const seen = new Set(); // source entries that still exist and should stay booked
  for (const e of args.attendanceOnly ? [] : bookEntries) {
    const id = String(e.id);
    if (isBreak(e, cfg)) continue; // breaks only count towards attendance
    const { payload, problem, skipped: skipReason, info } = buildPayload(e, cfg, tz, ctx);
    if (skipReason) { console.log(`SKIP ${id}: ${skipReason}`); continue; }
    seen.add(id);
    if (problem) { console.log(`SKIP ${id}: ${problem}`); continue; }

    const prev = sent[id];
    if (prev && stable(prev.payload) === stable(payload)) { stats.unchanged++; continue; }
    if (args.limit !== undefined && actions >= args.limit) { complete = false; break; }
    actions++;

    if (prev) {
      // pushed before, but changed since: update the Teambox entry
      const tid = extractId(prev.response);
      if (tid === undefined) {
        console.log(`SKIP ${id}: changed since the last push, but its Teambox id was not stored; change it in Teambox by hand`);
        continue;
      }
      if (args.dryRun) {
        console.log(`DRY-RUN would UPDATE timeentry ${tid}`, JSON.stringify(payload), `\n    [${info}]`);
      } else {
        const method = cfg.timeentry_update_method ?? "PUT";
        const res = await http(method, `${base}/api/0/timeentry/${tid}`, auth, stripForbidden(payload));
        if (res.success === false) die(`Teambox rejected the update of entry ${id}: ${JSON.stringify(res)}`);
        sent[id] = { payload, response: prev.response };
        save();
        console.log(`UPDATED ${id}: ${payload.hours}h ${payload.description}  [${info}]`);
      }
      stats.updated++;
      continue;
    }

    if (args.dryRun) {
      console.log("DRY-RUN would POST", JSON.stringify(payload), `\n    [${info}]`);
    } else {
      const res = await http("POST", `${base}/api/0/timeentry`, auth, stripForbidden(payload));
      if (res.success === false) die(`Teambox rejected entry ${id}: ${JSON.stringify(res)}`);
      if (extractId(res) === undefined) {
        console.log(`WARNING: no Teambox id found in the response for ${id}; it cannot be updated later. Response: ${JSON.stringify(res)}`);
      }
      sent[id] = { payload, response: res };
      save();
      console.log(`SENT ${id}: ${payload.hours}h ${payload.description}  [${info}]`);
    }
    stats.created++;
  }

  // Entries this script booked earlier for this day that no longer exist (or are no longer
  // tracked) in the source: remove them from Teambox. Only entries from sent.json are ever deleted.
  if (!args.attendanceOnly && !args.noDelete && complete) {
    const stale = Object.entries(sent).filter(
      ([sid, v]) => !sid.startsWith("attendance:") && v.payload?.date === day && !seen.has(sid));
    if (stale.length && !entries.length) {
      console.log(`WARNING: the source returned no entries for ${day}, so previously booked entries were NOT deleted`);
    } else {
      for (const [sid, v] of stale) {
        const tid = extractId(v.response);
        if (tid === undefined) {
          console.log(`WARNING: ${sid} no longer exists in the source, but its Teambox id was not stored; delete it in Teambox by hand`);
          continue;
        }
        if (args.dryRun) {
          console.log(`DRY-RUN would DELETE timeentry ${tid} (${v.payload.hours}h ${v.payload.description})`);
        } else {
          await http("DELETE", `${base}/api/0/timeentry/${tid}`, auth);
          delete sent[sid];
          save();
          console.log(`DELETED timeentry ${tid} (${v.payload.hours}h ${v.payload.description}): gone from the source`);
        }
        stats.deleted++;
      }
    }
  }
  if (!args.attendanceOnly) {
    const verb = args.dryRun ? "would be " : "";
    console.log(`${day}: ${stats.created} ${verb}created, ${stats.updated} ${verb}updated, ` +
      `${stats.deleted} ${verb}deleted, ${stats.unchanged} unchanged`);
  }

  // Attendance: one record per day; pushing the day again replaces what this script wrote.
  if (!args.noAttendance) {
    const key = `attendance:${day}`;
    const totals = bookedTotals(bookEntries, cfg, tz, ctx);
    const { payload, problem, summary, worked } = buildAttendance(entries, cfg, tz, day, totals.booked + totals.notTracked);
    warnIfDifferent(totals, worked, cfg);
    if (problem) {
      console.log(`Attendance ${day}: skipped, ${problem}`);
    } else if (sent[key] && stable(sent[key].payload) === stable(payload)) {
      console.log(`Attendance ${day}: unchanged`);
    } else {
      await syncAttendance({ base, token, day, payload, summary, cfg, args, sent, key, ours: Boolean(sent[key]) });
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
