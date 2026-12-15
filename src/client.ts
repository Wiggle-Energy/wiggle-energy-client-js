/** The `/public/v1` routes, with an access token from an `AccessTokenSource`. */

import {
  DeviceNotFoundError,
  DeviceRefusedError,
  ReadingsRejectedError,
  WiggleResponseError,
} from "./errors.ts";
import { apiError, type Fetch, headers, problemCode, readJson, send } from "./http.ts";
import { type Conditional, type Home, parseHome, parseRates, type Rates } from "./models.ts";
import {
  type AccessTokenSource,
  type ConnectionOptions,
  DEFAULT_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  normaliseBaseUrl,
} from "./oauth.ts";
import {
  type Device,
  type DeviceKind,
  MAX_BATCH,
  parseDevice,
  parseReadingsResult,
  type Reading,
  type ReadingsResult,
  readingJson,
  validateReading,
} from "./readings.ts";

const REJECTED_STATUSES = new Set([400, 413, 422]);

interface Answer {
  status: number;
  body: unknown;
  etag: string | null;
  retryAfter: string | null;
}

/** Options for a read that can be conditional. */
export interface ConditionalOptions {
  /** The ETag of the copy you hold. If nothing changed, the answer is not modified. */
  etag?: string;
}

/** Options for `getRates`. */
export interface RatesOptions extends ConditionalOptions {
  /** Start of the range. Default: now. */
  from?: Date;
  /** End of the range. Default: 48 hours after `from`. At most 7 days. */
  to?: Date;
}

/** A client for one grant's home. */
export class WiggleClient {
  readonly baseUrl: string;
  readonly clientName: string | undefined;
  readonly #auth: AccessTokenSource;
  readonly #fetch: Fetch;
  readonly #timeoutMs: number;

  constructor(auth: AccessTokenSource, options: ConnectionOptions = {}) {
    this.#auth = auth;
    this.baseUrl = normaliseBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.clientName = options.clientName;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** The home now: power, today's energy and costs, and the current unit price. */
  async getHome(options: ConditionalOptions = {}): Promise<Conditional<Home>> {
    return this.#conditional("/public/v1/home", options.etag, parseHome);
  }

  /** Published or fixed unit prices: import, export, gas and the tariff names. */
  async getRates(options: RatesOptions = {}): Promise<Conditional<Rates>> {
    const query = new URLSearchParams();
    if (options.from) {
      query.set("from", options.from.toISOString());
    }
    if (options.to) {
      query.set("to", options.to.toISOString());
    }
    const suffix = query.size ? `?${query.toString()}` : "";
    return this.#conditional(`/public/v1/rates${suffix}`, options.etag, parseRates);
  }

  /**
   * Declare a device, or update its name. Choose a key that stays the same for
   * the device (1 to 160 characters). A new kind for a key starts a new mapping,
   * and Wiggle keeps the readings of the old one. `created` is true when Wiggle
   * started a new mapping. Throws `DeviceRefusedError` for `too_many_devices`,
   * `history_unavailable` or `invalid_device`. Needs `readings:write`.
   */
  async declareDevice(
    key: string,
    kind: DeviceKind,
    name: string,
  ): Promise<{ device: Device; created: boolean }> {
    const answer = await this.#request("POST", "/public/v1/devices", { key, kind, name });
    if (answer.status === 409 || answer.status === 422) {
      const code = answer.status === 409 ? problemCode(answer.body) : undefined;
      throw new DeviceRefusedError(code ?? "invalid_device", answer.status);
    }
    this.#expect(answer, 200, 201);
    return { device: parseDevice(answer.body), created: answer.status === 201 };
  }

  /** The devices the grant's software declared. Needs `readings:write`. */
  async listDevices(): Promise<Device[]> {
    const answer = await this.#request("GET", "/public/v1/devices");
    this.#expect(answer, 200);
    const devices = (answer.body as { devices?: unknown } | undefined)?.devices;
    if (!Array.isArray(devices)) {
      throw new WiggleResponseError("the devices answer has no list", answer.status);
    }
    return devices.map(parseDevice);
  }

  /** Remove a device. Wiggle keeps its readings. Throws `DeviceNotFoundError`. */
  async removeDevice(key: string): Promise<void> {
    const answer = await this.#request("DELETE", `/public/v1/devices/${encodeURIComponent(key)}`);
    if (answer.status === 404) {
      throw new DeviceNotFoundError("Wiggle has no device with this key", 404);
    }
    this.#expect(answer, 204, 200);
  }

  /**
   * Send readings, in batches of at most 500, and add up what Wiggle did with
   * them. A refusal's `index` is the reading's position in `readings`. Each
   * batch counts against the grant's hourly batch limit. Throws
   * `ReadingsRejectedError` if Wiggle refuses a batch as a whole, and
   * `WiggleRateLimitError` past the limit. Needs `readings:write`.
   */
  async sendReadings(readings: readonly Reading[]): Promise<ReadingsResult> {
    readings.forEach(validateReading);
    const total: ReadingsResult = { stored: 0, duplicates: 0, skipped: 0, refused: [] };
    for (let start = 0; start < readings.length; start += MAX_BATCH) {
      const batch = readings.slice(start, start + MAX_BATCH);
      const answer = await this.#request("POST", "/public/v1/readings", {
        readings: batch.map(readingJson),
      });
      if (REJECTED_STATUSES.has(answer.status)) {
        const code = problemCode(answer.body);
        throw new ReadingsRejectedError(
          `Wiggle refused the readings (${answer.status}, ${code ?? "no code"})`,
          answer.status,
          code,
        );
      }
      this.#expect(answer, 200);
      const result = parseReadingsResult(answer.body);
      total.stored += result.stored;
      total.duplicates += result.duplicates;
      total.skipped += result.skipped;
      total.refused.push(
        ...result.refused.map((refusal) => ({ ...refusal, index: refusal.index + start })),
      );
    }
    return total;
  }

  async #conditional<T>(
    path: string,
    etag: string | undefined,
    parse: (body: unknown) => T,
  ): Promise<Conditional<T>> {
    const answer = await this.#request(
      "GET",
      path,
      undefined,
      etag ? { "If-None-Match": etag } : {},
    );
    if (answer.status === 304) {
      return { modified: false, value: null, etag: answer.etag ?? etag ?? "" };
    }
    this.#expect(answer, 200);
    return { modified: true, value: parse(answer.body), etag: answer.etag };
  }

  async #request(
    method: string,
    path: string,
    json?: unknown,
    extra: Record<string, string> = {},
  ): Promise<Answer> {
    const url = this.baseUrl + path;
    const token = await this.#auth.getAccessToken();
    const requestHeaders = headers(this.clientName, {
      Authorization: `Bearer ${token}`,
      ...(json === undefined ? {} : { "Content-Type": "application/json" }),
      ...extra,
    });
    const init: RequestInit = { method, headers: requestHeaders };
    if (json !== undefined) {
      init.body = JSON.stringify(json);
    }
    const response = await send(this.#fetch, url, init, this.#timeoutMs);
    return {
      status: response.status,
      body: await readJson(response),
      etag: response.headers.get("ETag"),
      retryAfter: response.headers.get("Retry-After"),
    };
  }

  #expect(answer: Answer, ...statuses: number[]): void {
    if (!statuses.includes(answer.status)) {
      throw apiError(answer.status, answer.body, answer.retryAfter);
    }
  }
}
