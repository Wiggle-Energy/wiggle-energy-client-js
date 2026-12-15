/**
 * Devices and readings that software sends to Wiggle with the `readings:write`
 * scope.
 *
 * Wiggle stores at most one reading of a measurement in each step: a minute,
 * or five minutes for an energy register. The first reading of a step holds
 * it, and a later one in the same step is skipped. So send one reading per
 * step, the last value once the step has ended. A reading sent again is a
 * duplicate and harmless.
 *
 * Power signs are Wiggle's: grid power is positive for import, battery power
 * is positive while the battery charges, solar power is positive for
 * generation, and an EV charger or heat pump is positive while it uses power.
 * Convert a sensor with the opposite sign before you send its readings.
 */

import { WiggleError, WiggleResponseError } from "./errors.ts";

/** The kinds of device Wiggle accepts. */
export const DeviceKind = {
  BATTERY: "battery",
  SOLAR: "solar",
  METER: "meter",
  EV: "ev",
  EV_CHARGER: "ev_charger",
  HEAT_PUMP: "heat_pump",
} as const;
export type DeviceKind = (typeof DeviceKind)[keyof typeof DeviceKind];

/** The measurements Wiggle accepts. */
export const Measurement = {
  POWER_W: "power_w",
  SOC: "soc",
  ENERGY_KWH: "energy_kwh",
  IMPORT_KWH: "import_kwh",
  EXPORT_KWH: "export_kwh",
  PLUGGED_IN: "plugged_in",
  CHARGING: "charging",
  FLOW_TEMPERATURE_C: "flow_temperature_c",
  ROOM_TEMPERATURE_C: "room_temperature_c",
  SET_POINT_C: "set_point_c",
} as const;
export type Measurement = (typeof Measurement)[keyof typeof Measurement];

/** At most this many devices for each home. */
export const MAX_DEVICES = 50;
/** At most this many readings in one batch. */
export const MAX_BATCH = 500;
/** Wiggle refuses a reading older than this many days. */
export const MAX_AGE_DAYS = 7;

const REGISTERS: ReadonlySet<Measurement> = new Set([
  Measurement.ENERGY_KWH,
  Measurement.IMPORT_KWH,
  Measurement.EXPORT_KWH,
]);
const BOOLEANS: ReadonlySet<Measurement> = new Set([Measurement.PLUGGED_IN, Measurement.CHARGING]);

/** The inclusive range Wiggle accepts for each numeric measurement. */
export const MEASUREMENT_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  [Measurement.POWER_W]: [-1_000_000, 1_000_000],
  [Measurement.SOC]: [0, 100],
  [Measurement.ENERGY_KWH]: [0, 1_000_000_000],
  [Measurement.IMPORT_KWH]: [0, 1_000_000_000],
  [Measurement.EXPORT_KWH]: [0, 1_000_000_000],
  [Measurement.FLOW_TEMPERATURE_C]: [-50, 150],
  [Measurement.ROOM_TEMPERATURE_C]: [-50, 150],
  [Measurement.SET_POINT_C]: [-50, 150],
};

/** Milliseconds in the step of a measurement: a minute, or five for a register. */
export function stepMs(measurement: Measurement): number {
  return (REGISTERS.has(measurement) ? 5 : 1) * 60_000;
}

/** The start of the step that `when` is in. */
export function stepStart(measurement: Measurement, when: Date): Date {
  const step = stepMs(measurement);
  return new Date(Math.floor(when.getTime() / step) * step);
}

/** One reading of one measurement of a device, at the time it was observed. */
export interface Reading {
  /** The key you declared the device with. */
  device: string;
  measurement: Measurement;
  observedAt: Date;
  value: number | boolean;
}

/** A device as Wiggle holds it. */
export interface Device {
  key: string;
  kind: DeviceKind | string;
  name: string;
  createdAt: Date;
  lastReadingAt: Date | null;
}

/** Why Wiggle refused one reading of a batch. */
export interface ReadingRefusal {
  /** The reading's position in the batch you sent. */
  index: number;
  reason:
    | "unknown_device"
    | "unknown_measurement"
    | "time_without_offset"
    | "too_old"
    | "in_future"
    | "invalid_value"
    | string;
}

/** What Wiggle did with a batch. */
export interface ReadingsResult {
  stored: number;
  duplicates: number;
  skipped: number;
  refused: ReadingRefusal[];
}

/** Check a reading before it is sent, so that a bad value fails here and not in a batch. */
export function validateReading(reading: Reading): void {
  if (!reading.device) {
    throw new WiggleError("a reading needs a device key");
  }
  if (Number.isNaN(reading.observedAt.getTime())) {
    throw new WiggleError("a reading needs a valid time");
  }
  if (BOOLEANS.has(reading.measurement)) {
    if (typeof reading.value !== "boolean") {
      throw new WiggleError(`${reading.measurement} takes true or false`);
    }
    return;
  }
  const range = MEASUREMENT_RANGES[reading.measurement];
  if (!range) {
    throw new WiggleError(`unknown measurement ${String(reading.measurement)}`);
  }
  if (typeof reading.value !== "number" || !Number.isFinite(reading.value)) {
    throw new WiggleError(`${reading.measurement} takes a number`);
  }
  const [low, high] = range;
  if (reading.value < low || reading.value > high) {
    throw new WiggleError(`${reading.measurement} must be from ${low} to ${high}`);
  }
}

/** The JSON body of one reading. Times keep their offset, as Wiggle requires. */
export function readingJson(reading: Reading): Record<string, unknown> {
  return {
    device: reading.device,
    measurement: reading.measurement,
    observed_at: reading.observedAt.toISOString(),
    value: reading.value,
  };
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new WiggleResponseError(`the API sent no ${what}`);
  }
  return value;
}

export function parseDevice(value: unknown): Device {
  if (typeof value !== "object" || value === null) {
    throw new WiggleResponseError("the API sent no device object");
  }
  const body = value as Record<string, unknown>;
  return {
    key: text(body.key, "key"),
    kind: text(body.kind, "kind"),
    name: text(body.name, "name"),
    createdAt: new Date(text(body.created_at, "created_at")),
    lastReadingAt: typeof body.last_reading_at === "string" ? new Date(body.last_reading_at) : null,
  };
}

export function parseReadingsResult(value: unknown): ReadingsResult {
  if (typeof value !== "object" || value === null) {
    throw new WiggleResponseError("the API sent no readings result");
  }
  const body = value as Record<string, unknown>;
  const count = (item: unknown): number => (typeof item === "number" ? item : 0);
  const refused = Array.isArray(body.refused) ? body.refused : [];
  return {
    stored: count(body.stored),
    duplicates: count(body.duplicates),
    skipped: count(body.skipped),
    refused: refused.map((item) => {
      const refusal = item as Record<string, unknown>;
      return { index: count(refusal.index), reason: String(refusal.reason) };
    }),
  };
}
