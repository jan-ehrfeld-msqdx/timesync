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
  const { from, to, helpers: h } = ctx;
  const base = baseUrl(ctx);
  const res = await h.http("GET", `${base}/time-entries/${h.fmtTs(from)}/${h.fmtTs(to)}`, await login(base, h));
  return res.timeEntries ?? []; // already in the common shape
}

export async function listActivities(ctx) {
  const { helpers: h } = ctx;
  const base = baseUrl(ctx);
  const res = await h.http("GET", `${base}/activities`, await login(base, h));
  return (res.activities ?? (Array.isArray(res) ? res : [])).map((a) => a.name);
}
