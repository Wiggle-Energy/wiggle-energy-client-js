/**
 * The OAuth device flow (RFC 8628), token refresh and revocation (RFC 7009)
 * for a public client. Public clients have no secret.
 */

import {
  AuthorizationPendingError,
  ExpiredTokenError,
  SlowDownError,
  WiggleAuthenticationError,
  WiggleConnectionError,
  WiggleRateLimitError,
  WiggleResponseError,
} from "./errors.ts";
import { type Fetch, headers, oauthError, readJson, retryAfter, send } from "./http.ts";
import {
  type DeviceAuthorization,
  parseDeviceAuthorization,
  parseTokenSet,
  Scope,
  type TokenSet,
} from "./models.ts";

/** The production API. Set `baseUrl` for staging or a white-label deployment. */
export const DEFAULT_BASE_URL = "https://api.wiggle.energy";
/** The client ID of software that uses this library without its own ID. */
export const DEFAULT_CLIENT_ID = "wiggle-energy-client";
export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
/** Seconds added to the poll interval after each `slow_down`. */
export const SLOW_DOWN_STEP_SECONDS = 5;
/** The longest wait between polls after an error, in seconds. */
export const MAX_BACKOFF_SECONDS = 60;
/** A token set is refreshed this many seconds before its access token expires. */
export const REFRESH_MARGIN_SECONDS = 60;
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Settings shared by `WiggleOAuth` and `WiggleClient`. */
export interface ConnectionOptions {
  /** The API's base address. Default: `https://api.wiggle.energy`. */
  baseUrl?: string;
  /** Sent in the `X-Wiggle-Client` header, for example `my-app/1.0.0`. */
  clientName?: string;
  /** The `fetch` to call. Default: the global `fetch`. */
  fetch?: Fetch;
  /** Milliseconds before a request is given up. Default: 30 000. */
  timeoutMs?: number;
}

export interface OAuthOptions extends ConnectionOptions {
  /** The client ID. Default: `wiggle-energy-client`. */
  clientId?: string;
}

/** Options for `waitForDeviceToken`. Tests replace `sleep` and `now`. */
export interface WaitOptions {
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Stop waiting when this signal aborts. */
  signal?: AbortSignal;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoff(intervalSeconds: number): number {
  return Math.min(Math.max(intervalSeconds * 2, 1), MAX_BACKOFF_SECONDS);
}

export function normaliseBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

/** OAuth calls for one public client. */
export class WiggleOAuth {
  readonly clientId: string;
  readonly baseUrl: string;
  readonly clientName: string | undefined;
  readonly #fetch: Fetch;
  readonly #timeoutMs: number;

  constructor(options: OAuthOptions = {}) {
    this.clientId = options.clientId ?? DEFAULT_CLIENT_ID;
    this.baseUrl = normaliseBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.clientName = options.clientName;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get deviceAuthorizationUrl(): string {
    return `${this.baseUrl}/oauth/device_authorization`;
  }

  get tokenUrl(): string {
    return `${this.baseUrl}/oauth/token`;
  }

  get revokeUrl(): string {
    return `${this.baseUrl}/oauth/revoke`;
  }

  /** Ask for a device code and a user code (RFC 8628 section 3.1). */
  async startDeviceAuthorization(
    scopes: readonly string[] = [Scope.READ],
  ): Promise<DeviceAuthorization> {
    const body = await this.#postForm(this.deviceAuthorizationUrl, {
      client_id: this.clientId,
      scope: scopes.join(" "),
    });
    return parseDeviceAuthorization(body);
  }

  /**
   * Poll the token endpoint once (RFC 8628 section 3.4). Throws
   * `AuthorizationPendingError` until the owner decides, and `SlowDownError`,
   * `AccessDeniedError`, `ExpiredTokenError` or another `OAuthError` as the API
   * answers.
   */
  async pollDeviceToken(device: DeviceAuthorization): Promise<TokenSet> {
    const body = await this.#postForm(this.tokenUrl, {
      grant_type: DEVICE_CODE_GRANT_TYPE,
      device_code: device.deviceCode,
      client_id: this.clientId,
    });
    return parseTokenSet(body);
  }

  /**
   * Poll until the owner approves the code, and return the grant's first
   * tokens. Waits `interval` seconds between polls, adds 5 seconds for each
   * `slow_down`, and doubles the wait (up to 60 seconds) after a connection
   * error or a rate limit. Throws `ExpiredTokenError` when the code expires and
   * `AccessDeniedError` when the owner denies it.
   */
  async waitForDeviceToken(
    device: DeviceAuthorization,
    options: WaitOptions = {},
  ): Promise<TokenSet> {
    const sleep = options.sleep ?? defaultSleep;
    const now = options.now ?? Date.now;
    const deadline = now() + device.expiresIn * 1000;
    let interval = device.interval;
    for (;;) {
      options.signal?.throwIfAborted();
      const remaining = deadline - now();
      if (remaining <= 0) {
        throw new ExpiredTokenError("expired_token", "the code expired before approval");
      }
      await sleep(Math.min(interval * 1000, remaining));
      options.signal?.throwIfAborted();
      try {
        return await this.pollDeviceToken(device);
      } catch (error) {
        if (error instanceof AuthorizationPendingError) {
          continue;
        }
        if (error instanceof SlowDownError) {
          interval = Math.max(interval + SLOW_DOWN_STEP_SECONDS, error.interval ?? 0);
          continue;
        }
        if (error instanceof WiggleRateLimitError) {
          interval = Math.max(backoff(interval), error.retryAfter ?? 0);
          continue;
        }
        if (error instanceof WiggleConnectionError) {
          interval = backoff(interval);
          continue;
        }
        throw error;
      }
    }
  }

  /** Exchange a refresh token for a new set. The old refresh token ends. */
  async refresh(refreshToken: string): Promise<TokenSet> {
    const body = await this.#postForm(this.tokenUrl, {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: this.clientId,
    });
    return parseTokenSet(body);
  }

  /** End the grant that a refresh or access token belongs to (RFC 7009). */
  async revoke(token: string): Promise<void> {
    await this.#postForm(this.revokeUrl, { token, client_id: this.clientId });
  }

  async #postForm(url: string, data: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await send(
      this.#fetch,
      url,
      {
        method: "POST",
        headers: headers(this.clientName, {
          "Content-Type": "application/x-www-form-urlencoded",
        }),
        body: new URLSearchParams(data).toString(),
      },
      this.#timeoutMs,
    );
    const body = await readJson(response);
    if (response.status === 429) {
      throw new WiggleRateLimitError(retryAfter(response.headers.get("Retry-After")));
    }
    if (response.status >= 500) {
      throw new WiggleConnectionError(`server error ${response.status} from ${url}`);
    }
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const record = body as Record<string, unknown>;
      if (typeof record.error === "string") {
        throw oauthError(record);
      }
    }
    if (response.status >= 400) {
      throw new WiggleResponseError(
        `unexpected answer ${response.status} from ${url}`,
        response.status,
      );
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new WiggleResponseError(`answer from ${url} is not a JSON object`, response.status);
    }
    return body as Record<string, unknown>;
  }
}

/** Gives `WiggleClient` a valid access token for each request. */
export interface AccessTokenSource {
  getAccessToken(): Promise<string>;
}

/**
 * Holds a token set and refreshes it before the access token expires. The
 * refresh token rotates on every refresh, so store each new set that
 * `onTokens` receives: an old refresh token no longer works.
 */
export class TokenAuth implements AccessTokenSource {
  readonly #oauth: WiggleOAuth;
  #tokens: TokenSet;
  readonly #onTokens: ((tokens: TokenSet) => void | Promise<void>) | undefined;
  readonly #now: () => number;
  #refreshing: Promise<TokenSet> | undefined;

  constructor(
    oauth: WiggleOAuth,
    tokens: TokenSet,
    onTokens?: (tokens: TokenSet) => void | Promise<void>,
    now: () => number = Date.now,
  ) {
    this.#oauth = oauth;
    this.#tokens = tokens;
    this.#onTokens = onTokens;
    this.#now = now;
  }

  get tokens(): TokenSet {
    return this.#tokens;
  }

  /** A valid access token. Concurrent calls share one refresh. */
  async getAccessToken(): Promise<string> {
    if (this.#tokens.expiresAt.getTime() - this.#now() > REFRESH_MARGIN_SECONDS * 1000) {
      return this.#tokens.accessToken;
    }
    if (!this.#refreshing) {
      this.#refreshing = this.#refresh().finally(() => {
        this.#refreshing = undefined;
      });
    }
    return (await this.#refreshing).accessToken;
  }

  async #refresh(): Promise<TokenSet> {
    if (!this.#tokens.refreshToken) {
      throw new WiggleAuthenticationError("the access token expired and has no refresh token");
    }
    const tokens = await this.#oauth.refresh(this.#tokens.refreshToken);
    this.#tokens = tokens;
    await this.#onTokens?.(tokens);
    return tokens;
  }
}
