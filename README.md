# Time entries -> Teambox

`sync.mjs` reads time entries from a **source**, books them in Teambox (time entries and
attendance) and can be run every day. Run `node sync.mjs --help` for all options.

## Sources

Choose the input with `"source"` in `config.json`:

| source | what it reads |
|---|---|
| `{ "type": "csv", ... }` (default) | a CSV export (from any tool that can export CSV, or Excel) |
| `"yourname"` / `{ "type": "yourname" }` | `sources/yourname.mjs`, a plug-in from the sources folder |
| `{ "type": "module", "path": "./x.mjs" }` | a plug-in file anywhere |

Each plug-in file documents its own settings in the comment at the top of the file.

**Rule: everything a source needs lives inside its own `source` block**, for example the address
of an API, the file, or column names. Plug-ins read nothing else from `config.json`:

```json
"source": { "type": "myapi", "base_url": "https://api.example.com/v1" }
```
Credentials are the exception: they never go into the config, but into environment variables or `.env`.

The **category** of an entry selects the phase and the label, its **tags** select the project
(client tag). Break categories, skip rules, rounding and attendance work the same for every source.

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
export async function fetchEntries({ day, tz, from, to, source, args, helpers }) {
  // from/to: UTC Date objects for the start and end of `day` in `tz`; `source` is your config block
  // (e.g. source.base_url). Read every setting from there, nothing from the rest of config.json
  return [{
    id: "unique-and-stable-id",
    activity: { name: "Development" },                       // category
    duration: { startedAt: "2026-12-16T07:00:00.000",        // UTC, no "Z"
                stoppedAt: "2026-12-16T09:00:00.000" },
    note: { text: "what I did", tags: [{ id: 1, key: "acme", label: "Acme" }], mentions: [] },
  }];
}
export async function listActivities({ source, tz, args, helpers }) { return ["Development"]; } // optional
```

`helpers` offers `http`, `die`, `needEnv`, `fmtTs`, `parseTs`, `zonedToUtc`, `pad` and a few more
(see `sync.mjs`). The `id` must stay the same for the same entry between runs, because it is how
the script finds what it booked earlier.

## Files

- `sync.mjs` core script, `sources/` input plug-ins, `config.json` your settings (from `config.example.json`)
- `sent.json` what was booked (keep it with the script), `sync.log` output of scheduled runs
- `run-sync.cmd` launcher for Windows Task Scheduler; secrets in environment variables or `.env`
