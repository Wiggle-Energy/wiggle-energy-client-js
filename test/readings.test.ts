import assert from "node:assert/strict";
import { test } from "node:test";

import { Measurement, retryAfter, stepMs, stepStart } from "../src/index.ts";

test("energy registers step every five minutes, other measurements every minute", () => {
  assert.equal(stepMs(Measurement.IMPORT_KWH), 300_000);
  assert.equal(stepMs(Measurement.POWER_W), 60_000);
  const when = new Date("2026-12-10T10:07:42Z");
  assert.equal(stepStart(Measurement.EXPORT_KWH, when).toISOString(), "2026-12-10T10:05:00.000Z");
  assert.equal(stepStart(Measurement.SOC, when).toISOString(), "2026-12-10T10:07:00.000Z");
});

test("Retry-After takes seconds or an HTTP date", () => {
  assert.equal(retryAfter("12"), 12);
  const now = Date.parse("2026-12-10T10:00:00Z");
  assert.equal(retryAfter("Thu, 10 Dec 2026 10:00:30 GMT", now), 30);
  assert.equal(retryAfter(null), undefined);
  assert.equal(retryAfter("soon"), undefined);
});
