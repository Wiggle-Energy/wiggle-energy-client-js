import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DeviceKind,
  DeviceNotFoundError,
  DeviceRefusedError,
  Measurement,
  PlanRequiredError,
  type Reading,
  ReadingsRejectedError,
  ScopeRequiredError,
  WiggleAuthenticationError,
  WiggleClient,
  WiggleConnectionError,
  WiggleError,
  WiggleRateLimitError,
} from "../src/index.ts";
import { mockFetch, staticToken } from "./helpers.ts";

const HOME = {
  as_of: "2026-12-10T10:00:00Z",
  home_id: "home-1",
  local_date: "2026-12-10",
  power: { value_w: "445", observed_at: "2026-12-10T09:59:50Z", state: "fresh" },
  today: {
    import_kwh: "9.254",
    export_kwh: null,
    gas_kwh: "72.3",
    cost_gbp: "2.359288626",
    cost_includes_standing_charge: true,
    gas_cost_gbp: null,
  },
  current_rate: {
    import_gbp_per_kwh: "0.260799",
    interval_start: "2026-12-10T10:00:00Z",
    interval_end: "2026-12-10T10:30:00Z",
    estimated: false,
  },
};

function client(fetch: ReturnType<typeof mockFetch>["fetch"]): WiggleClient {
  return new WiggleClient(staticToken, { fetch, baseUrl: "https://api.staging.example" });
}

test("the home reads with the bearer token and keeps missing values as null", async () => {
  const { fetch, calls } = mockFetch([{ json: HOME, headers: { ETag: 'W/"h1"' } }]);

  const answer = await client(fetch).getHome();

  assert.equal(calls[0]?.url, "https://api.staging.example/public/v1/home");
  assert.equal(calls[0]?.headers.authorization, "Bearer access-1");
  assert.ok(answer.modified);
  assert.equal(answer.etag, 'W/"h1"');
  assert.equal(answer.value.power.valueW, "445");
  assert.equal(answer.value.today.exportKwh, null);
  assert.equal(answer.value.today.gasCostGbp, null);
  assert.equal(answer.value.homeId, "home-1");
  assert.equal(answer.value.localDate, "2026-12-10");
  assert.equal(answer.value.currentRate?.importGbpPerKwh, "0.260799");
});

test("an unchanged home answers not modified with the ETag", async () => {
  const { fetch, calls } = mockFetch([{ status: 304, headers: { ETag: 'W/"h1"' } }]);

  const answer = await client(fetch).getHome({ etag: 'W/"h1"' });

  assert.equal(calls[0]?.headers["if-none-match"], 'W/"h1"');
  assert.equal(answer.modified, false);
  assert.equal(answer.value, null);
  assert.equal(answer.etag, 'W/"h1"');
});

test("rates give import, export, gas and the tariff names", async () => {
  const { fetch, calls } = mockFetch([
    {
      json: {
        rates: [
          {
            interval_start: "2026-12-10T10:00:00Z",
            interval_end: "2026-12-10T10:30:00Z",
            import_gbp_per_kwh: "0.25",
            export_gbp_per_kwh: "0.15",
            estimated: false,
          },
          {
            interval_start: "2026-12-10T10:30:00Z",
            interval_end: "2026-12-10T11:00:00Z",
            import_gbp_per_kwh: "0.07",
            export_gbp_per_kwh: null,
            estimated: true,
          },
        ],
        import_tariff: "Agile Octopus",
        export_tariff: "Outgoing Octopus",
        gas_tariff: null,
        gas: {
          unit_gbp_per_kwh: "0.06",
          standing_charge_gbp_per_day: null,
          valid_from: "2026-04-01T00:00:00Z",
          valid_to: null,
          estimated: false,
        },
      },
    },
  ]);
  const from = new Date("2026-12-10T10:00:00Z");

  const answer = await client(fetch).getRates({ from });

  assert.equal(
    calls[0]?.url,
    "https://api.staging.example/public/v1/rates?from=2026-12-10T10%3A00%3A00.000Z",
  );
  assert.ok(answer.modified);
  assert.equal(answer.value.rates.length, 2);
  assert.equal(answer.value.rates[0]?.exportGbpPerKwh, "0.15");
  assert.equal(answer.value.rates[1]?.exportGbpPerKwh, null);
  assert.equal(answer.value.importTariff, "Agile Octopus");
  assert.equal(answer.value.gasTariff, null);
  assert.equal(answer.value.gas?.unitGbpPerKwh, "0.06");
  assert.equal(answer.value.gas?.standingChargeGbpPerDay, null);
});

test("403 answers become plan and scope errors, 401 an authentication error", async () => {
  const { fetch } = mockFetch([
    { status: 403, json: { detail: "plan_required" } },
    { status: 403, json: { type: "https://api.wiggle.energy/errors/scope_required" } },
    { status: 401, json: { detail: "authentication required" } },
    { status: 503 },
  ]);
  const api = client(fetch);
  await assert.rejects(api.getHome(), PlanRequiredError);
  await assert.rejects(api.getHome(), ScopeRequiredError);
  await assert.rejects(api.getHome(), WiggleAuthenticationError);
  await assert.rejects(api.getHome(), WiggleConnectionError);
});

test("a 429 gives Retry-After in seconds", async () => {
  const { fetch } = mockFetch([{ status: 429, headers: { "Retry-After": "42" } }]);
  await assert.rejects(client(fetch).getRates(), (error: unknown) => {
    assert.ok(error instanceof WiggleRateLimitError);
    assert.equal(error.retryAfter, 42);
    return true;
  });
});

test("a network failure is a connection error", async () => {
  const { fetch } = mockFetch([{ error: new TypeError("fetch failed") }]);
  await assert.rejects(client(fetch).getHome(), WiggleConnectionError);
});

test("devices are declared, listed and removed", async () => {
  const device = {
    key: "battery",
    kind: "battery",
    name: "Battery",
    created_at: "2026-12-09T12:00:00Z",
    last_reading_at: null,
  };
  const { fetch, calls } = mockFetch([
    { status: 201, json: device },
    { status: 200, json: device },
    { json: { devices: [device] } },
    { status: 204 },
    { status: 404, json: { detail: "not_found" } },
  ]);
  const api = client(fetch);

  const created = await api.declareDevice("battery", DeviceKind.BATTERY, "Battery");
  const again = await api.declareDevice("battery", DeviceKind.BATTERY, "Battery");
  const devices = await api.listDevices();
  await api.removeDevice("battery");

  assert.equal(created.created, true);
  assert.equal(again.created, false);
  assert.equal(JSON.parse(calls[0]?.body ?? "{}").kind, "battery");
  assert.equal(devices[0]?.lastReadingAt, null);
  assert.equal(calls[3]?.method, "DELETE");
  assert.equal(calls[3]?.url, "https://api.staging.example/public/v1/devices/battery");
  await assert.rejects(api.removeDevice("battery"), DeviceNotFoundError);
});

test("a refused device declaration names the reason", async () => {
  const { fetch } = mockFetch([
    { status: 409, json: { detail: "too_many_devices" } },
    { status: 409, json: { detail: "history_unavailable" } },
    { status: 422, json: { detail: [] } },
  ]);
  const api = client(fetch);
  for (const code of ["too_many_devices", "history_unavailable", "invalid_device"]) {
    await assert.rejects(api.declareDevice("x", DeviceKind.SOLAR, "Solar"), (error: unknown) => {
      assert.ok(error instanceof DeviceRefusedError);
      assert.equal(error.code, code);
      return true;
    });
  }
});

test("readings go in batches of 500 and the refusals keep their positions", async () => {
  const observedAt = new Date("2026-12-10T10:00:00Z");
  const readings: Reading[] = Array.from({ length: 501 }, (_, index) => ({
    device: "grid",
    measurement: Measurement.POWER_W,
    observedAt: new Date(observedAt.getTime() + index * 60_000),
    value: index,
  }));
  const { fetch, calls } = mockFetch([
    { json: { stored: 499, duplicates: 1, skipped: 0, refused: [] } },
    { json: { stored: 0, duplicates: 0, skipped: 0, refused: [{ index: 0, reason: "too_old" }] } },
  ]);

  const result = await client(fetch).sendReadings(readings);

  assert.equal(calls.length, 2);
  const first = JSON.parse(calls[0]?.body ?? "{}");
  assert.equal(first.readings.length, 500);
  assert.equal(first.readings[0].observed_at, "2026-12-10T10:00:00.000Z");
  assert.equal(result.stored, 499);
  assert.equal(result.duplicates, 1);
  assert.deepEqual(result.refused, [{ index: 500, reason: "too_old" }]);
});

test("a reading outside its range or of the wrong type fails before sending", async () => {
  const { fetch, calls } = mockFetch([]);
  const api = client(fetch);
  const at = new Date();
  await assert.rejects(
    api.sendReadings([
      { device: "battery", measurement: Measurement.SOC, observedAt: at, value: 101 },
    ]),
    WiggleError,
  );
  await assert.rejects(
    api.sendReadings([
      { device: "car", measurement: Measurement.PLUGGED_IN, observedAt: at, value: 1 },
    ]),
    WiggleError,
  );
  assert.equal(calls.length, 0);
});

test("a batch refused as a whole is a rejected-readings error", async () => {
  const { fetch } = mockFetch([{ status: 413, json: { detail: "too_many_readings" } }]);
  await assert.rejects(
    client(fetch).sendReadings([
      { device: "grid", measurement: Measurement.POWER_W, observedAt: new Date(), value: 10 },
    ]),
    (error: unknown) => {
      assert.ok(error instanceof ReadingsRejectedError);
      assert.equal(error.code, "too_many_readings");
      return true;
    },
  );
});
