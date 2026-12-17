import test from "node:test";
import assert from "node:assert/strict";
import { resolveDays } from "../sync.mjs";
import { TZ } from "./common.mjs";

test("a plain date is returned as it is", () => {
  const days = resolveDays("2026-12-16", TZ).map((d) => d.ymd ?? d);
  assert.deepEqual(days, ["2026-12-16"]);
});

test("'last week' is the previous Monday to Sunday (seven days)", () => {
  const days = resolveDays("last week", TZ).map((d) => d.ymd ?? d);
  assert.equal(days.length, 7);
  assert.equal(new Date(days[0] + "T12:00:00Z").getUTCDay(), 1, "starts on a Monday");
  assert.equal(new Date(days[6] + "T12:00:00Z").getUTCDay(), 0, "ends on a Sunday");
});

test("'this week' starts on a Monday and 'yesterday' is one day", () => {
  const week = resolveDays("this week", TZ).map((d) => d.ymd ?? d);
  assert.equal(new Date(week[0] + "T12:00:00Z").getUTCDay(), 1);
  assert.equal(resolveDays("yesterday", TZ).length, 1);
  assert.equal(resolveDays("today", TZ).length, 1);
});
