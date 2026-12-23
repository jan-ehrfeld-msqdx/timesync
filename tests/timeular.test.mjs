import test from "node:test";
import assert from "node:assert/strict";
import { fetchEntries } from "../sources/timeular.mjs";
import { HELPERS } from "../sync.mjs";
import { TZ } from "./common.mjs";

const iso = (d) => d.toISOString().slice(0, 23);
const from = new Date(Date.now() - 3 * 3600000);
const to = new Date(Date.now() + 3 * 3600000);
const stopped = { id: 1, activity: { name: "Coding" }, duration: { startedAt: iso(from), stoppedAt: iso(new Date(from.getTime() + 3600000)) } };

// fake API: sign-in, the time entry list and the running timer
function load(running, source = {}) {
  const http = async (method, url) => {
    if (url.endsWith("/developer/sign-in")) return { token: "t" };
    if (url.includes("/time-entries/")) return { timeEntries: [{ ...stopped }] };
    if (url.endsWith("/tracking")) return running;
    throw new Error(`unexpected ${method} ${url}`);
  };
  const helpers = { ...HELPERS, http, needEnv: () => "x", die: (m) => { throw new Error(m); } };
  return fetchEntries({ day: "2026-12-16", tz: TZ, from, to, args: {}, helpers, source: { type: "timeular", base_url: "https://x/api/v4", ...source } });
}

const timer = (startedAt) => ({ id: 2, activity: { name: "Coding" }, startedAt: iso(startedAt), note: { text: "n", tags: [] } });

test("a running timer is added as an entry that ends now", async () => {
  const entries = await load(timer(new Date(Date.now() - 30 * 60000)));
  assert.equal(entries.length, 2);
  const run = entries[1];
  assert.equal(run.id, 2);
  assert.equal(run.note.text, "n");
  const end = HELPERS.parseTs(run.duration.stoppedAt).getTime();
  assert.ok(Math.abs(end - Date.now()) < 5000, "stops at the current time");
});

test("no running timer, include_running: false, or a timer from another day: only stopped entries", async () => {
  assert.equal((await load({})).length, 1, "nothing running");
  assert.equal((await load(timer(new Date(Date.now() - 600000)), { include_running: false })).length, 1);
  assert.equal((await load(timer(new Date(from.getTime() - 86400000)))).length, 1, "started before the day");
});
