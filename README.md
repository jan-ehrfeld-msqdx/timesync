# Time entries -> Teambox

`sync.mjs` reads time entries from a **source**, books them in Teambox (time entries and
attendance) and can be run every day. Run `node sync.mjs --help` for all options.

## Sources

Choose the input with `"source"` in `config.json`:

| source                                    | what it reads                                              |
| ----------------------------------------- | ---------------------------------------------------------- |
| `{ "type": "csv", ... }` (default)        | a CSV export (from any tool that can export CSV, or Excel) |
| `"yourname"` / `{ "type": "yourname" }`   | `sources/yourname.mjs`, a plug-in from the sources folder  |
| `{ "type": "module", "path": "./x.mjs" }` | a plug-in file anywhere                                    |

Each plug-in file documents its own settings in the comment at the top of the file.

**Rule: everything a source needs lives inside its own `source` block**, for example the address
of an API, the file, or column names. Plug-ins read nothing else from `config.json`:

```json
"source": { "type": "myapi", "base_url": "https://api.example.com/v1" }
```

Credentials are the exception: they never go into the config, but into environment variables or `.env`.

The **category** of an entry selects the phase and the label, its **tags** select the project
(client tag). Break categories, skip rules, rounding and attendance work the same for every source.

### Timeular: running timer

A timer that is still running is booked up to the current time (today's entry grows with each sync, the existing
Teambox entry is updated). It counts towards attendance as well. Set `"include_running": false` in the
`source` block to book only stopped entries.

### CSV example

```json
"source": {
  "type": "csv",
  "file": "C:\\timesync\\export.csv",
  "date_format": "DD.MM.YYYY",
  "columns": {
    "activity": "Kategorie", "note": "Beschreibung", "tags": "Tags",
    "start_date": "Datum", "start_time": "Beginn", "end_date": "Datum", "end_time": "Ende"
  }
}
```

Instead of `end_*` you can give a `duration` column (`1:30:00`, `1:30` or decimal hours). A single
`start` / `end` column with date and time together also works. Timestamps are read as local time in
`timezone` unless `"timestamps": "utc"` or the value carries an offset. Several tags go in one cell,
separated by `tag_separator` (default `,`). Rows without a category use `default_activity`. Use
`--file export.csv` to pick the file on the command line. `node sync.mjs --list-activities` prints the
categories found in the file.

Entries are recognised by a fingerprint of category, time and note (or an `id` column). Editing a row
therefore counts as a new entry and replaces the old booking when you push the day again.

### Writing your own source

Create `sources/mysource.mjs` and use `"source": "mysource"`:

```js
export async function fetchEntries({
  day,
  tz,
  from,
  to,
  source,
  args,
  helpers,
}) {
  // from/to: UTC Date objects for the start and end of `day` in `tz`; `source` is your config block
  // (e.g. source.base_url). Read every setting from there, nothing from the rest of config.json
  return [
    {
      id: "unique-and-stable-id",
      activity: { name: "Development" }, // category
      duration: {
        startedAt: "2026-12-16T07:00:00.000", // UTC, no "Z"
        stoppedAt: "2026-12-16T09:00:00.000",
      },
      note: {
        text: "what I did",
        tags: [{ id: 1, key: "acme", label: "Acme" }],
        mentions: [],
      },
    },
  ];
}
export async function listActivities({ source, tz, args, helpers }) {
  return ["Development"];
} // optional
```

`helpers` offers `http`, `die`, `needEnv`, `fmtTs`, `parseTs`, `zonedToUtc`, `pad` and a few more
(see `sync.mjs`). The `id` must stay the same for the same entry between runs, because it is how
the script finds what it booked earlier.

## Projects, phases and defaults (`config.json`)

This part of the config is the same for every source. It decides where an entry is booked in Teambox.

```json
"defaults": { "employee": 123, "service": 6, "rate": 38 },
"fallback": { "project": 345, "phase": 567, "fields": { "rate": 12 } },
"projects": {
  "acme": {
    "project": 789,
    "phases": { "Appointments": "Abstimmungen", "*": "Technische Umsetzung" },
    "labels": { "Appointments": "Abstimmung" },
    "fields": { "rate": 45 }
  }
}
```

- **`projects`**: the key is the client tag (case-insensitive). An entry is booked on the project of the first
  of its tags that matches a key.
  - `project`: the Teambox project id (see below).
  - `phases`: category -> phase. The value is the phase **name** (looked up among the active phases of the
    project in Teambox) or a phase id number. `"*"` is used for every category without its own rule; without
    a matching rule or `"*"` the entry is reported as a problem and not booked.
  - `labels` (optional): replaces the category text in the description for this client (`"Internal": ""`
    leaves the label out). Falls back to the top-level `labels`.
  - `fields` (optional): extra values sent with every booking of this client, e.g. a different `rate`.
- **`fallback`**: used when no tag matches any client. Needs a fixed `project` and `phase` id (no names).
- **`defaults`**: values sent with every booking; `fields` of a project (or of the fallback) override them.
  - `employee`: your user id in Teambox (`userid` in the Teambox result below)
  - `service`: the service/function (`functionid` in the result)
  - `rate`: the rate id (`rateid` in the result), usually different per project, so set it in that project's `fields`

### Finding the ids

Open Teambox in the browser, go to a day that is **not closed** and click an entry that is already booked.
Open the browser developer tools (F12 -> Network) and look at the last `plannedexpenditure.json` response.
It contains:

| key in the result | meaning        | use in config                                  |
| ----------------- | -------------- | ---------------------------------------------- |
| `jobid`           | project id     | `projects.<client>.project`                    |
| `rateid` / `rate` | rate id        | `rate` in `defaults` or the project's `fields` |
| `userid`          | employee (you) | `defaults.employee`                            |
| `functionid`      | service        | `defaults.service`                             |

To find the ids of a new client, book one entry for that client by hand in Teambox first, then read the
values from the request as described. Phases need no id: use their name in `phases`.

## Enrichers (ticket numbers and details from git)

An enricher adds detail to the entries after they were read. Switch them on with an `enrich` list in
`config.json`; each block holds all settings of its enricher, and `--no-enrich` skips them for one run.
The built-in one is `git` (`enrichers/git.mjs`, the settings are documented at the top of that file):

```json
"enrich": [ {
  "type": "git",
  "activities": ["Coding"],
  "repos": [ { "path": "C:\\dev\\acme-api", "tag": "Acme" }, { "path": "C:\\dev\\beta-web", "tag": "Beta" } ],
  "note_format": "{ticket} {commits}"
} ]
```

How it works:

- List every repo you work in once, with the client tag it belongs to. The same entry can contain commits
  from several repos; commits of a repo only count for entries of its own client.
- **Only your own commits count.** The author email must match exactly. By default the `user.email` of each
  repo is used (set `authors` to change that); a repo where it is unknown is skipped with a warning.
- Only commits whose time lies inside an entry of the listed categories are used; all others are ignored.
- The entry is divided into 15-minute slots. Each used commit gets the same number of slots, leftover slots go
  to the newest commits first, and with more commits than slots only the newest ones that fit are used.
- The ticket number comes from the commit message, otherwise from the branch you were on at that time
  (from the git reflog of that clone). Slots are added up per ticket, and each ticket becomes its own booking.
- The branch name is always the local one. A branch you renamed (`git branch -m`) counts under its new name, also
  for commits made before the rename. Only if the reflog knows nothing (e.g. commits pulled in), the branch the
  commit was reached through is used: local branches first, a remote branch (without `origin/`) only as last resort.
  `main`, `master` etc. are never used for that.
- Checking out a branch counts as work on it even without commits (e.g. a review): a checkout inside a time entry
  becomes a booking with the branch's ticket/topic, unless you committed on that branch in the same entry.
  A branch that was already checked out when the entry started counts too, if nothing else (commits or checkouts)\n  happened in the entry. Checkouts of `main`/`master`/`staging`/`dev`/`develop` and detached HEADs are ignored.
- `note_format` takes `{ticket}`, `{branch}` (branch name without prefix and without the leading ticket number,
  dashes as spaces: `feature/123-new-slider` -> `new slider`; empty on main/master/develop), `{commits}` (commit
  subjects, without the ticket number) and `{note}` (the original note). The ticket number is always included in the description, even if the format leaves `{ticket}` out.
- Ticket numbers are found in the commit message, then in the branch name (via `ticket_pattern`), then as a plain
  number right after the branch prefix: `feature/123-new-slider` -> `123`, `fix/124-error-fixes` -> `124`
  (`branch_number_pattern` changes that).
- A bare number gets `ticket_prefix` put in front, so Teambox receives `ABC-123`. The prefix depends on the
  client tag of the Timeular entry, so each client can have its own ticket format:
  `"ticket_prefix": { "Acme": "ACME", "Beta": "BETA", "*": "ABC" }` (`"*"` is the fallback; a plain string
  `"ticket_prefix": "ABC"` applies to all clients; a trailing dash is added if missing).
- If git produced a description, it is used as is, without the activity label ("Coding:"). The label only
  appears when no git description could be generated.
- Without a ticket, commits on the same branch are grouped into one booking and described by the branch name without prefix, dashes and underscores turned into spaces:
  `feature/new-slider` -> `Coding: new slider` (`branch_format`, default `{branch}`; also takes `{commits}` and `{note}`).
  Commits on `main`/`master`/`develop` have no topic and are grouped together with their commit subjects. The result replaces the note, so `description_format` still adds the label in front.
- The branch type is added in front of the description: `main`/`master`/`staging`/`dev`/`develop` -> `Konfiguration`,
  `release/1.0.0` -> `Release 1.0.0` (e.g. `Konfiguration: tweak settings`). Other prefixes (`fix/`, `feature/`) never appear in\n  the description. A remote name in front (`origin/staging`) is dropped, so it behaves like the local branch.
- Entries without matching commits are booked as they are. Pushing a day again replaces earlier bookings.
  Attendance is always based on the original entries.
- Running with `--no-enrich` on a day that was pushed with git details books the plain entries instead and
  removes the split ones.

Write your own enricher the same way as a source: an `enrichers/yourname.mjs` exporting
`async function enrich({ entries, day, tz, from, to, settings, args, helpers })` that returns entries in the
common shape (it may replace one entry by several, each with a stable, distinct `id`).

## Scheduling (Windows Task Scheduler)

Register one task with several daily triggers (12:00, 14:00, 16:00, 18:00, 19:00). Run in PowerShell from this
folder (no admin needed):

```powershell
$script   = Join-Path (Get-Location) "run-sync.cmd"
$action   = New-ScheduledTaskAction -Execute $script -WorkingDirectory (Split-Path $script)
$triggers = "12:00","14:00","16:00","18:00","19:00" | ForEach-Object { New-ScheduledTaskTrigger -Daily -At $_ }
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
            -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

Register-ScheduledTask -TaskName "TimeSync" -Action $action -Trigger $triggers -Settings $settings `
  -Description "Runs timesync run-sync.cmd" -Force
```

- `-StartWhenAvailable` runs missed slots only once after the machine is back (e.g. after a vacation), not once per missed run.
- The task runs as the current user while logged in; a console window appears briefly on each run.
- Check: `Get-ScheduledTask -TaskName TimeSync | Get-ScheduledTaskInfo`; test: `Start-ScheduledTask -TaskName TimeSync`;
  remove: `Unregister-ScheduledTask -TaskName TimeSync -Confirm:$false`.

## Files

- `sync.mjs` core script, `sources/` input plug-ins, `config.json` your settings (from `config.example.json`)
- `sent.json` what was booked (keep it with the script), `sync.log` output of scheduled runs
- `run-sync.cmd` launcher for Windows Task Scheduler; secrets in environment variables or `.env`

## Tests

The tests need nothing but Node (no packages, no token, no network). Run all of them from this folder:

    node --test

Run a single file, or only the tests whose name contains a word:

    node --test tests/git.test.mjs
    node --test --test-name-pattern="ticket"

What is covered:

- `payload.test.mjs`: client tag -> project, activity -> phase, labels, defaults and per-project fields, 15-minute rounding, skip rules, fallback project, no closing property.
- `attendance.test.mjs`: work/pause periods, the 30-minute minimum break, rounding.
- `dates.test.mjs`: `today`, `yesterday`, `this week`, `last week`.
- `csv.test.mjs`: the CSV source (columns, date formats, durations, stable ids, bad rows).
- `timeular.test.mjs`: the Timeular source with a fake API (running timer, `include_running`).
- `git.test.mjs`: the git enricher, using throw-away git repos with fixed commit dates (tickets, branches, prefixes per client, own commits only, slots).
- `e2e.test.mjs`: runs `sync.mjs` against a fake Teambox server on localhost: create, update, delete, closed days, hand-filled attendance, `--dry-run`.

The git tests need `git` on the PATH. Nothing touches your real Teambox, Timeular or repositories.
