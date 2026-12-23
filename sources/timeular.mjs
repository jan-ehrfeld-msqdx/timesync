// Source plug-in: Timeular / EARLY (API v4).
// Config:  "source": { "type": "timeular", "base_url": "https://api.early.app/api/v4" }
// "base_url" is required: all settings of a source live inside its "source" block.
// Needs the environment variables TIMEULAR_API_KEY and TIMEULAR_API_SECRET.
// Tags on a note become tags, activities become categories.

const sessions = new Map(); // base url -> auth header (sign in once per run)

function baseUrl({ source, helpers: h }) {
  if (!source.base_url) {
    h.die('The timeular source needs the API address inside the source block, for example:\n' +
          '  "source": { "type": "timeular", "base_url": "https://api.early.app/api/v4" }');
  }
  return source.base_url.replace(/\/+$/, "");
}

async function login(base, h) {
  if (!sessions.has(base)) {
    const res = await h.http("POST", `${base}/developer/sign-in`, {}, {
      apiKey: h.needEnv("TIMEULAR_API_KEY"),
      apiSecret: h.needEnv("TIMEULAR_API_SECRET"),
    });
    if (!res.token) h.die(`Timeular/EARLY sign-in returned no token: ${JSON.stringify(res)}`);
    sessions.set(base, { Authorization: `Bearer ${res.token}` });
  }
  return sessions.get(base);
}

export async function fetchEntries(ctx) {
  const { from, to, source, helpers: h } = ctx;
  const base = baseUrl(ctx);
  const auth = await login(base, h);
  const res = await h.http("GET", `${base}/time-entries/${h.fmtTs(from)}/${h.fmtTs(to)}`, auth);
  const entries = res.timeEntries ?? []; // already in the common shape

  // a running timer is not in that list: book it up to now ("include_running": false turns this off)
  if (source.include_running !== false) {
    const tracking = await h.http("GET", `${base}/tracking`, auth);
    const started = tracking?.startedAt && h.parseTs(tracking.startedAt);
    const now = new Date();
    if (started && started >= from && started < to && started < now && tracking.activity) {
      entries.push({
        id: tracking.id,
        activity: tracking.activity,
        duration: { startedAt: tracking.startedAt, stoppedAt: h.fmtTs(now < to ? now : to) },
        note: tracking.note,
        _running: true,
      });
    }
  }
  return entries;
}

export async function listActivities(ctx) {
  const { helpers: h } = ctx;
  const base = baseUrl(ctx);
  const res = await h.http("GET", `${base}/activities`, await login(base, h));
  return (res.activities ?? (Array.isArray(res) ? res : [])).map((a) => a.name);
}
