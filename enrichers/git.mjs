// Enricher: add ticket numbers and commit details from your git repositories.
//
// Config (all settings live in this block):
//   "enrich": [ {
//     "type": "git",
//     "activities": ["Coding"],            // only entries of these categories are enriched
//     "repos": [                           // every repo you work in; list them all once
//       { "path": "C:\\dev\\acme-api", "tag": "Acme" },   // "tag": the client these commits belong to
//       { "path": "C:\\dev\\beta-web", "tag": "Beta" }
//     ],
//     "authors": ["me@company.com"],       // optional; default: git's user.email of each repo
//     "ticket_pattern": "[A-Z][A-Z0-9]+-\\d+",   // regular expression for ticket numbers
//     "time_field": "author",              // "author" (default, survives rebases) or "committer"
//     "slot_minutes": 15,                  // booking step
//     "note_format": "{ticket} {commits}", // placeholders: {ticket} {branch} {commits} {note}
//     "max_commits": 5,                    // commit subjects shown per booking
//     "include_merges": false
//   } ]
//
// Rules
//  - ONLY YOUR OWN COMMITS count: the commit's author email must match exactly (case-insensitive).
//    Without "authors" the repo's own `git config user.email` is used; if that is not set, the
//    repo is skipped with a warning (never everyone's commits).
//  - A commit counts for an entry if its time lies inside the entry and the repo's "tag" matches the
//    entry's client tag (repos without a tag match every client). Other commits are ignored.
//  - The entry is divided into slots (default 15 min). Every counted commit gets the same number of
//    slots; leftover slots go to the NEWEST commits first. With more commits than slots only the newest
//    commits that fit are used.
//  - The ticket comes from the commit message, otherwise from the branch you were on at that time
//    (read from the git reflog). Slots are summed per ticket and each ticket becomes its own booking.
//    Bare branch numbers get "ticket_prefix" (one prefix, or one per client tag): 123 -> ABC-123.
//    The ticket number is always part of the booking's description, whatever note_format says.
//  - An entry without counted commits stays as it is.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

let H;

const git = (repo, args) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

const lc = (s) => String(s ?? "").trim().toLowerCase();

function authorsFor(repo, settings) {
  const explicit = repo.authors ?? settings.authors;
  if (explicit?.length) return explicit.map(lc);
  try {
    const mail = lc(git(repo.path, ["config", "user.email"]));
    if (mail) return [mail];
  } catch { /* handled below */ }
  console.log(`WARNING: git: no author known for ${repo.path} (set user.email there or "authors" in config); repo skipped`);
  return null;
}

// branch checked out at a given time, from the HEAD reflog ("checkout: moving from A to B")
function branchTimeline(repoPath) {
  let remotes = [];
  try { remotes = git(repoPath, ["remote"]).split(/\r?\n/).filter(Boolean); } catch { /* no remotes */ }
  // a remote ref (origin/staging) is the same branch as the local one: drop the remote name
  const local = (n) => { const r = remotes.find((x) => n.startsWith(`${x}/`)); return r ? n.slice(r.length + 1) : n; };
  let out = "";
  try { out = git(repoPath, ["reflog", "show", "--date=unix", "--format=%gd%x09%gs", "HEAD"]); } catch { return []; }
  const events = [];
  const renames = [];
  for (const line of out.split(/\r?\n/)) {
    const [gd, gs] = line.split("\t");
    const t = gd?.match(/\{(\d+)\}/);
    const m = gs?.match(/^checkout: moving from (.+) to (.+)$/);
    if (t && m) events.push({ t: Number(t[1]) * 1000, from: m[1], to: m[2] });
    const r = gs?.match(/^Branch: renamed refs\/heads\/(.+) to refs\/heads\/(.+)$/);
    if (t && r) renames.push({ t: Number(t[1]) * 1000, from: r[1], to: r[2] });
  }
  // the reflog lists newest first; reverse it so that switches within the same second keep their order
  renames.reverse().sort((a, b) => a.t - b.t);
  // a renamed branch counts under its newest name, also for what happened before the rename
  const current = (name, t) => renames.reduce((n, r) => (r.t >= t && r.from === n ? r.to : n), name);
  return events.reverse().sort((a, b) => a.t - b.t)
    .map((e) => ({ ...e, from: local(current(e.from, e.t)), to: local(current(e.to, e.t)) }));
}

function branchAt(events, timeMs) {
  if (!events.length) return undefined;
  let current = events[0].from; // before the first recorded switch
  for (const e of events) {
    if (e.t <= timeMs) current = e.to;
    else break;
  }
  return /^[0-9a-f]{7,40}$/.test(current) ? undefined : current; // detached HEAD: no branch
}

const NO_TOPIC = new Set(['', 'main', 'master', 'staging', 'develop', 'dev', 'development', 'trunk', 'head']);

// work type derived from the branch: main/master/staging/dev* -> Konfiguration, release/1.0.0 -> Release 1.0.0
function kindOf(branch) {
  const b = String(branch ?? "").trim();
  if (/^(main|master|staging|dev|develop|development|dev[-_/].*)$/i.test(b)) return "Konfiguration";
  const rel = b.match(/^release\/(.+)$/i);
  return rel ? `Release ${rel[1]}` : "";
}

// branch currently checked out ("" when detached)
function headBranch(repoPath) {
  try { return git(repoPath, ["symbolic-ref", "--short", "-q", "HEAD"]).trim(); } catch { return ""; }
}

function loadCommits(settings, from, to) {
  const timeIndex = settings.time_field === "committer" ? 2 : 1;
  const re = new RegExp(settings.ticket_pattern ?? "[A-Z][A-Z0-9]+-\\d+");
  const numRe = new RegExp(settings.branch_number_pattern ?? "^(?:[^/]+/)?(\\d+)(?=[-_/]|$)");
  const seen = new Set();
  const commits = [];
  commits.repos = [];
  for (const repo of settings.repos ?? []) {
    if (!repo.path || !existsSync(repo.path)) { console.log(`WARNING: git: repo path not found: ${repo.path}`); continue; }
    const authors = authorsFor(repo, settings);
    if (!authors) continue;
    let out;
    try {
      // committer date is never earlier than the author date, so --since the start of the day is safe
      const args = ["log", "--source", "--branches", "--remotes", `--since=${Math.floor(from.getTime() / 1000) - 3600}`,
        "--format=%H%x09%at%x09%ct%x09%ae%x09%S%x09%s"];
      if (!settings.include_merges) args.push("--no-merges");
      out = git(repo.path, args);
    } catch (e) {
      console.log(`WARNING: git: could not read ${repo.path}: ${String(e.stderr ?? e.message).trim().split("\n")[0]}`);
      continue;
    }
    const timeline = branchTimeline(repo.path);
    for (const line of out.split(/\r?\n/)) {
      if (!line) continue;
      const [hash, at, ct, email, source, ...rest] = line.split("\t");
      if (!authors.includes(lc(email))) continue; // only my own commits
      if (seen.has(hash)) continue;
      seen.add(hash);
      const time = Number([at, ct][timeIndex - 1]) * 1000;
      if (time < from.getTime() || time >= to.getTime()) continue;
      const subject = rest.join("\t");
      // the branch checked out at that time (local); if the reflog knows nothing, a local branch containing
      // the commit, and only then a remote one
      const branch = branchAt(timeline, time) ?? sourceBranch(source);
      commits.push({ hash, time, subject, ...describe(branch, subject), tag: repo.tag, repo: repo.path });
    }
    // checked-out branches without own commits (e.g. a review) still count as work on that branch
    for (const e of timeline) {
      if (e.t < from.getTime() || e.t >= to.getTime()) continue;
      if (/^[0-9a-f]{7,40}$/.test(e.to) || NO_TOPIC.has(lc(e.to))) continue;
      commits.push({ hash: `checkout:${repo.path}:${e.t}:${e.to}`, time: e.t, subject: "", checkout: true,
        branch: e.to, ...describe(e.to, ""), tag: repo.tag, repo: repo.path });
    }
    commits.repos.push({ path: repo.path, tag: repo.tag, timeline, head: headBranch(repo.path), describe });
  }
  return commits;

  // fallback when the reflog knows nothing: the ref the commit was reached through (local branches are
  // listed before remote ones); remote name stripped; main/master etc. say nothing about the work
  function sourceBranch(ref) {
    const name = String(ref ?? "").replace(/^refs\/heads\//, "").replace(/^refs\/remotes\/[^/]+\//, "");
    return NO_TOPIC.has(lc(name)) ? "" : name;
  }

  function describe(branch, subject) {
    // ticket: pattern in the commit message, pattern in the branch name, or a plain number right after
    // the branch prefix (feature/123-new-slider -> 123)
    const ticket = subject.match(re)?.[0] ?? branch.match(re)?.[0] ?? "";
    // a bare number from the branch (feature/123-x); the prefix depends on the client, so it is added per entry
    const bare = ticket ? "" : branch.match(numRe)?.[1] ?? "";
    // no ticket: the branch topic groups the commits (feature/slider -> "slider"); main/master/develop have none
    const kind = kindOf(branch);
    const isRelease = kind.startsWith("Release ");
    const noName = NO_TOPIC.has(lc(branch)) || isRelease; // the release number is already part of the kind
    const topic = ticket || bare || noName ? "" : branch.replace(/^(?:[^/]+\/)+/, "").replace(/[-_]+/g, " ").trim();
    // {branch} placeholder: branch name without prefix and without a leading ticket/number, dashes as spaces
    const branchText = noName ? "" : branch.replace(/^(?:[^/]+\/)+/, "")
      .replace(new RegExp(`^(?:${re.source}|\\d+)[-_\\s]*`), "").replace(/[-_]+/g, " ").trim();
    return { ticket, bare, topic, branchText, kind, branchName: branch };
  }
}

const stripTicket = (subject, ticket) => {
  if (!ticket) return subject.trim();
  const i = subject.indexOf(ticket);
  return (i >= 0 && i < 4 ? subject.slice(i + ticket.length).replace(/^[\s:\]\)\-–—_.]+/, "") : subject).trim() || subject.trim();
};

// ticket_prefix: "ABC" for everything, or per client tag: { "Acme": "ACME", "Beta": "BETA-", "*": "ABC" }
function prefixFor(settings, client) {
  const p = settings.ticket_prefix;
  if (!p) return "";
  const v = typeof p === "string" ? p : (Object.entries(p).find(([k]) => lc(k).replace(/^#/, "") === client)?.[1] ?? p["*"] ?? "");
  return v && !/[^A-Za-z0-9]$/.test(v) ? `${v}-` : v; // "ABC" -> "ABC-"
}

function render(template, vals) {
  return template
    .replace(/\{(\w+)\}/g, (_, k) => vals[k] ?? "")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,\-–/|]+|[\s:;,\-–/|]+$/g, "")
    .trim();
}

export async function enrich(ctx) {
  H = ctx.helpers;
  const { entries, settings, from, to } = ctx;
  const activities = new Set((settings.activities ?? ["Coding"]).map(lc));
  if (!entries.some((e) => activities.has(lc(e.activity?.name)))) return entries;

  const commits = loadCommits(settings, from, to);
  const slotMs = (settings.slot_minutes ?? 15) * 60000;
  const maxCommits = settings.max_commits ?? 5;
  const format = settings.note_format ?? "{ticket} {commits}";
  const out = [];
  const claimed = new Set(); // a commit is used by one entry only (matters at shared boundaries)

  for (const entry of entries) {
    if (!activities.has(lc(entry.activity?.name)) || !entry.duration?.stoppedAt) { out.push(entry); continue; }
    const start = H.parseTs(entry.duration.startedAt).getTime();
    const stop = H.parseTs(entry.duration.stoppedAt).getTime();
    const client = H.clientOf(entry);
    const prefix = prefixFor(settings, client);
    let inside = commits
      .map((c) => ({ ...c, ticket: c.ticket || (c.bare ? prefix + c.bare : "") }))
      .filter((c) => !claimed.has(c.hash) && c.time >= start && c.time <= stop &&
        (!c.tag || lc(c.tag).replace(/^#/, "") === client))
      .sort((a, b) => b.time - a.time); // newest first
    // a checkout only counts for branches without commits in this entry (once per branch)
    const committed = new Set(inside.filter((c) => !c.checkout).map((c) => `${c.repo}\n${c.branchName}`));
    const seenCheckout = new Set();
    inside = inside.filter((c) => {
      if (!c.checkout) return true;
      const key = `${c.repo}\n${c.branchName}`;
      if (committed.has(key) || seenCheckout.has(key)) return false;
      seenCheckout.add(key);
      return true;
    });
    if (!inside.length) {
      // nothing happened in this entry: the branch that was checked out all along is the work (e.g. no commit yet)
      for (const r of commits.repos) {
        if (r.tag && lc(r.tag).replace(/^#/, "") !== client) continue;
        const b = r.timeline.length ? branchAt(r.timeline, start) : r.head;
        if (!b || NO_TOPIC.has(lc(b))) continue;
        const c = { hash: `active:${r.path}:${start}:${b}`, time: start, subject: "", checkout: true, branchName: b,
          ...r.describe(b, ""), tag: r.tag, repo: r.path };
        inside.push({ ...c, ticket: c.ticket || (c.bare ? prefix + c.bare : "") });
      }
    }
    if (!inside.length) { out.push(entry); continue; }

    const slots = Math.max(1, Math.round((stop - start) / slotMs));
    const used = inside.slice(0, slots); // only the newest commits that fit into the slots
    const dropped = inside.length - used.length;
    const base = Math.floor(slots / used.length);
    const extra = slots % used.length; // leftover slots: newest commits first
    used.forEach((c, i) => { c.slots = base + (i < extra ? 1 : 0); claimed.add(c.hash); });

    const groups = new Map();
    for (const c of used) {
      const key = c.ticket || (c.topic ? `topic:${c.topic}` : c.kind ? `kind:${c.kind}` : "");
      const g = groups.get(key) ?? { ticket: c.ticket, topic: c.topic, slots: 0, commits: [], first: Infinity };
      g.slots += c.slots;
      g.commits.push(c);
      g.first = Math.min(g.first, c.time);
      groups.set(key, g);
    }
    if (dropped) {
      console.log(`NOTE ${entry.id}: ${inside.length} commits but only ${slots} slots; the ${dropped} oldest commit(s) were left out`);
    }

    let cursor = start;
    for (const g of [...groups.values()].sort((a, b) => a.first - b.first)) {
      const chrono = g.commits.sort((a, b) => a.time - b.time);
      const subjects = [...new Set(chrono.filter((c) => c.subject).map((c) => stripTicket(c.subject, g.ticket)))];
      const shown = subjects.slice(0, maxCommits).join("; ") + (subjects.length > maxCommits ? ` (+${subjects.length - maxCommits} more)` : "");
      const branches = [...new Set(chrono.map((c) => c.branchText).filter(Boolean))].join(", ");
      const vals = { ticket: g.ticket, branch: branches, commits: shown, note: entry.note?.text ?? "" };
      // without a ticket but with a branch topic, the branch_format applies (default: just the topic)
      let text = render(!g.ticket && g.topic ? (settings.branch_format ?? "{branch}") : format, vals);
      // the ticket number always ends up in the description, even if note_format leaves {ticket} out
      if (g.ticket && !text.includes(g.ticket)) text = `${g.ticket} ${text}`.trim();
      const kinds = [...new Set(chrono.map((c) => c.kind).filter(Boolean))].join(", ");
      if (kinds && !text.includes(kinds)) text = `${kinds}: ${text}`.replace(/:\s*$/, "");
      const end = cursor + g.slots * slotMs;
      out.push({
        ...entry,
        id: `${entry.id}#${g.ticket || g.topic || g.commits[0].kind || "none"}`,
        duration: { startedAt: H.fmtTs(new Date(cursor)), stoppedAt: H.fmtTs(new Date(end)) },
        note: { ...(entry.note ?? {}), text },
        _noLabel: !!text, // the git description replaces the "Coding:" label
        _info: `git: ${g.ticket || (g.topic ? `branch ${g.topic}` : "no ticket")}, ${g.slots} slot(s) from ${g.commits.length} commit(s)`,
      });
      cursor = end;
    }
  }
  return out;
}
