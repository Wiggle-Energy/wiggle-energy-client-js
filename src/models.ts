/**
 * What the API answers, as camelCase objects. Money, energy and power are
 * decimal strings, as the API sends them, so no precision is lost; parse them
 * with your own decimal type if you calculate with them. Missing or unknown
 * values are `null`, never zero. Times are `Date` objects.
 */

import { WiggleResponseError } from "./errors.ts";

/** The scopes a public client can ask for. */
export const Scope = {
  READ: "read",
  READINGS_WRITE: "readings:write",
} as const;
export type Scope = (typeof Scope)[keyof typeof Scope];

/** Every scope, for a client that asks once for everything it may need later. */
export const ALL_SCOPES: readonly Scope[] = Object.values(Scope);

/** The state of the home's power reading. */
export type ReadingState =
  | "fresh"
  | "delayed"
  | "stale"
  | "offline"
  | "unavailable"
  | "reconnecting"
  | "recovered"
  | "importing";

/** A device code and the user code to show (RFC 8628 section 3.2). */
export interface DeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | null;
  /** Seconds until the codes expire. */
  expiresIn: number;
  /** Seconds to wait between polls. */
  interval: number;
}

/** A grant's tokens. The refresh token rotates on every refresh. */
export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** When the access token expires. */
  expiresAt: Date;
  scopes: string[];
}

export interface Power {
  valueW: string | null;
  observedAt: Date | null;
  state: ReadingState | string;
}

export interface Today {
  importKwh: string | null;
  exportKwh: string | null;
  gasKwh: string | null;
  /** Electricity: import cost less export income. */
  costGbp: string | null;
  costIncludesStandingCharge: boolean;
  /** Gas unit cost plus today's gas standing charge. */
  gasCostGbp: string | null;
}

export interface Rate {
  importGbpPerKwh: string;
  intervalStart: Date;
  intervalEnd: Date;
  /** True until the supplier's own figures confirm the rate. */
  estimated: boolean;
}

export interface Home {
  asOf: Date;
  homeId: string | null;
  /** The home's local date, `YYYY-MM-DD`. */
  localDate: string | null;
  power: Power;
  today: Today;
  currentRate: Rate | null;
}

export interface RateInterval {
  intervalStart: Date;
  intervalEnd: Date;
  importGbpPerKwh: string;
  /** Only where the export agreement has a published price; otherwise `null`. */
  exportGbpPerKwh: string | null;
  estimated: boolean;
}

export interface GasPrice {
  unitGbpPerKwh: string | null;
  standingChargeGbpPerDay: string | null;
  validFrom: Date;
  validTo: Date | null;
  estimated: boolean;
}

export interface Rates {
  rates: RateInterval[];
  importTariff: string | null;
  exportTariff: string | null;
  gasTariff: string | null;
  gas: GasPrice | null;
}

/** An answer that may be "not modified" (HTTP 304) for a request with an ETag. */
export type Conditional<T> =
  | { modified: true; value: T; etag: string | null }
  | { modified: false; value: null; etag: string };

type Json = Record<string, unknown>;

function record(value: unknown, what: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new WiggleResponseError(`the API sent no ${what} object`);
  }
  return value as Json;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function requiredText(value: unknown, what: string): string {
  if (typeof value !== "string") {
    throw new WiggleResponseError(`the API sent no ${what}`);
  }
  return value;
}

function date(value: unknown, what: string): Date {
  const parsed = new Date(requiredText(value, what));
  if (Number.isNaN(parsed.getTime())) {
    throw new WiggleResponseError(`the API sent an invalid ${what}`);
  }
  return parsed;
}

function optionalDate(value: unknown, what: string): Date | null {
  return value === null || value === undefined ? null : date(value, what);
}

export function parseDeviceAuthorization(value: unknown): DeviceAuthorization {
  const body = record(value, "device authorization");
  return {
    deviceCode: requiredText(body.device_code, "device_code"),
    userCode: requiredText(body.user_code, "user_code"),
    verificationUri: requiredText(body.verification_uri, "verification_uri"),
    verificationUriComplete: text(body.verification_uri_complete),
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : 600,
    interval: typeof body.interval === "number" ? body.interval : 5,
  };
}

export function parseTokenSet(value: unknown, now: number = Date.now()): TokenSet {
  const body = record(value, "token");
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 900;
  return {
    accessToken: requiredText(body.access_token, "access_token"),
    refreshToken: requiredText(body.refresh_token, "refresh_token"),
    expiresAt: new Date(now + expiresIn * 1000),
    scopes: typeof body.scope === "string" ? body.scope.split(" ").filter(Boolean) : [],
  };
}

function parseRate(value: unknown): Rate | null {
  if (value === null || value === undefined) {
    return null;
  }
  const body = record(value, "rate");
  return {
    importGbpPerKwh: requiredText(body.import_gbp_per_kwh, "import_gbp_per_kwh"),
    intervalStart: date(body.interval_start, "interval_start"),
    intervalEnd: date(body.interval_end, "interval_end"),
    estimated: body.estimated === true,
  };
}

export function parseHome(value: unknown): Home {
  const body = record(value, "home");
  const power = record(body.power, "power");
  const today = record(body.today, "today");
  return {
    asOf: date(body.as_of, "as_of"),
    homeId: text(body.home_id),
    localDate: text(body.local_date),
    power: {
      valueW: text(power.value_w),
      observedAt: optionalDate(power.observed_at, "observed_at"),
      state: requiredText(power.state, "state"),
    },
    today: {
      importKwh: text(today.import_kwh),
      exportKwh: text(today.export_kwh),
      gasKwh: text(today.gas_kwh),
      costGbp: text(today.cost_gbp),
      costIncludesStandingCharge: today.cost_includes_standing_charge === true,
      gasCostGbp: text(today.gas_cost_gbp),
    },
    currentRate: parseRate(body.current_rate),
  };
}

export function parseRates(value: unknown): Rates {
  const body = record(value, "rates");
  const intervals = Array.isArray(body.rates) ? body.rates : [];
  const gas = body.gas === null || body.gas === undefined ? null : record(body.gas, "gas");
  return {
    rates: intervals.map((item) => {
      const interval = record(item, "rate interval");
      return {
        intervalStart: date(interval.interval_start, "interval_start"),
        intervalEnd: date(interval.interval_end, "interval_end"),
        importGbpPerKwh: requiredText(interval.import_gbp_per_kwh, "import_gbp_per_kwh"),
        exportGbpPerKwh: text(interval.export_gbp_per_kwh),
        estimated: interval.estimated === true,
      };
    }),
    importTariff: text(body.import_tariff),
    exportTariff: text(body.export_tariff),
    gasTariff: text(body.gas_tariff),
    gas:
      gas === null
        ? null
        : {
            unitGbpPerKwh: text(gas.unit_gbp_per_kwh),
            standingChargeGbpPerDay: text(gas.standing_charge_gbp_per_day),
            validFrom: date(gas.valid_from, "valid_from"),
            validTo: optionalDate(gas.valid_to, "valid_to"),
            estimated: gas.estimated === true,
          },
  };
}
