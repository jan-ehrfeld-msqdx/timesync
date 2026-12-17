// Source plug-in: CSV file (any tool that exports CSV: Toggl, Clockify, Excel, ...).
// Config:
//   "source": {
//     "type": "csv",
//     "file": "C:\\path\\export.csv",       // or pass  --file export.csv  on the command line
//     "delimiter": ";",                      // optional, detected automatically
//     "date_format": "YYYY-MM-DD",           // or DD.MM.YYYY, MM/DD/YYYY, ...
//     "timestamps": "local",                 // "local" (config timezone, default) or "utc"
//     "tag_separator": ",",
//     "default_activity": "Work",            // used when there is no category column
//     "columns": {                           // names of the columns in the CSV header
//       "activity": "Category",              // the category of the entry
//       "note": "Description",
//       "tags": "Tags",                      // several tags separated by tag_separator
//       "start": "Start",                    // a full date+time column, or:
//       "start_date": "Start date", "start_time": "Start time",
//       "end": "End",                        // or end_date + end_time, or:
//       "duration": "Duration",              // 1:30:00, 1:30 or decimal hours
//       "id": "Id"                           // optional; otherwise derived from the row
//     }
//   }
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";

let H; // helpers from the core script, set on each call

// RFC 4180-style CSV (quotes, embedded delimiters/newlines); delimiter auto-detected
function parseCsv(text, delimiter) {
  text = text.replace(/^\uFEFF/, "");
  const firstLine = text.split(/\r?\n/, 1)[0];
  const delim = delimiter ?? [";", "\t", ","].map((d) => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

function parseDatePart(str, fmt) {
  const nums = str.split(/\D+/).filter(Boolean).map(Number);
  const order = String(fmt ?? "YYYY-MM-DD").toUpperCase().match(/YYYY|MM|DD/g) ?? [];
  const o = {};
  order.forEach((t, i) => { o[t] = nums[i]; });
  if (![o.YYYY, o.MM, o.DD].every(Number.isInteger)) throw new Error(`cannot read date "${str}" as ${fmt}`);
  return `${o.YYYY}-${H.pad(o.MM)}-${H.pad(o.DD)}`;
}

// "2026-12-16 08:30", "16.12.2026 08:30:15", "2026-12-16T08:30Z", date and time given separately...
function parseMoment(datePart, timePart, srcCfg, tz) {
  let str = timePart !== undefined ? `${datePart} ${timePart}` : datePart;
  str = String(str).trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/.test(str) && /\d{4}-\d{2}-\d{2}T/.test(str)) return new Date(str); // has an offset
  const m = str.match(/^(.+?)[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!m) throw new Error(`cannot read date/time "${str}"`);
  let h = Number(m[2]);
  if (m[5]) h = (h % 12) + (m[5].toUpperCase() === "PM" ? 12 : 0);
  const ymd = parseDatePart(m[1], srcCfg.date_format);
  if (srcCfg.timestamps === "utc") {
    const [y, mo, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, mo - 1, d, h, Number(m[3]), Number(m[4] ?? 0)));
  }
  return H.zonedToUtc(ymd, h, Number(m[3]), Number(m[4] ?? 0), tz);
}

function parseDurationHours(v) {
  const s = String(v).trim();
  const hms = s.match(/^(\d+):(\d{2})(?::(\d{2}))?$/);
  if (hms) return Number(hms[1]) + Number(hms[2]) / 60 + Number(hms[3] ?? 0) / 3600;
  const n = Number(s.replace(",", "."));
  if (!Number.isFinite(n)) throw new Error(`cannot read duration "${v}"`);
  return n;
}

function readRows(ctx) {
  const { source, args } = ctx;
  const file = args.file ?? source.file;
  if (!file) H.die('The csv source needs a file: set "source.file" in config.json or use --file export.csv');
  if (!existsSync(file)) H.die(`CSV file not found: ${file}`);
  const rows = parseCsv(readFileSync(file, "utf8"), source.delimiter);
  if (rows.length < 2) return [];
  const header = rows[0].map((x) => x.trim().toLowerCase());
  const index = (name) => {
    const i = header.indexOf(String(name).trim().toLowerCase());
    if (i < 0) H.die(`CSV column "${name}" not found. Columns in the file: ${rows[0].join(", ")}`);
    return i;
  };
  const cols = Object.fromEntries(Object.entries(source.columns ?? {}).map(([k, v]) => [k, index(v)]));
  if (cols.start === undefined && cols.start_date === undefined) {
    H.die('source.columns needs "start" (or "start_date" and "start_time")');
  }
  return rows.slice(1).map((r, n) => ({
    n: n + 2,
    get: (k) => (cols[k] === undefined ? "" : (r[cols[k]] ?? "").trim()),
  }));
}

function toEntry({ get, n }, source, tz) {
  try {
    const start = parseMoment(get("start") || get("start_date"), get("start") ? undefined : get("start_time"), source, tz);
    let end;
    if (get("end") || get("end_date")) {
      end = parseMoment(get("end") || get("end_date"), get("end") ? undefined : get("end_time"), source, tz);
    } else if (get("duration")) {
      end = new Date(start.getTime() + parseDurationHours(get("duration")) * 3600000);
    } else {
      throw new Error('needs an end time or a duration (columns "end" / "end_date"+"end_time" / "duration")');
    }
    const activity = get("activity") || source.default_activity || "Work";
    const tags = get("tags").split(source.tag_separator ?? ",").map((t) => t.trim()).filter(Boolean)
      .map((label, i) => ({ id: i + 1, key: label.toLowerCase(), label }));
    const entry = {
      activity: { name: activity },
      duration: { startedAt: H.fmtTs(start), stoppedAt: H.fmtTs(end) },
      note: { text: get("note"), tags, mentions: [] },
    };
    entry.id = get("id") ||
      "csv-" + createHash("sha1").update(JSON.stringify([activity, entry.duration, entry.note.text])).digest("hex").slice(0, 12);
    return entry;
  } catch (e) {
    console.log(`WARNING: CSV row ${n}: ${e.message}; row ignored`);
    return null;
  }
}

export async function fetchEntries(ctx) {
  H = ctx.helpers;
  const from = ctx.from.getTime();
  const to = ctx.to.getTime();
  return readRows(ctx).map((row) => toEntry(row, ctx.source, ctx.tz)).filter(Boolean).filter((e) => {
    const t = H.parseTs(e.duration.startedAt).getTime();
    return t >= from && t < to;
  });
}

export async function listActivities(ctx) {
  H = ctx.helpers;
  return [...new Set(readRows(ctx).map((r) => r.get("activity")).filter(Boolean))].sort();
}
