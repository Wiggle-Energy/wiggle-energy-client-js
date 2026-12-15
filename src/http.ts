import {
  AccessDeniedError,
  AuthorizationPendingError,
  ExpiredTokenError,
  InvalidClientError,
  InvalidGrantError,
  OAuthError,
  PlanRequiredError,
  ScopeRequiredError,
  SlowDownError,
  WiggleAuthenticationError,
  WiggleConnectionError,
  WiggleForbiddenError,
  WiggleRateLimitError,
  WiggleResponseError,
} from "./errors.ts";

/** The `fetch` this library calls: the global one, or one you pass in. */
export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Headers for every call. `clientName` goes in `X-Wiggle-Client`. */
export function headers(
  clientName: string | undefined,
  extra: Record<string, string> = {},
): Record<string, string> {
  const result: Record<string, string> = { Accept: "application/json", ...extra };
  if (clientName) {
    result["X-Wiggle-Client"] = clientName;
  }
  return result;
}

/** Call `fetch`, and turn a network failure or a timeout into `WiggleConnectionError`. */
export async function send(
  fetcher: Fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetcher(url, { ...init, signal });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new WiggleConnectionError(`could not reach ${url}: ${reason}`);
  }
}

/** The JSON body of an answer, or `undefined` when it has none or is not JSON. */
export async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const OAUTH_ERRORS: Record<string, new (code: string, description?: string) => OAuthError> = {
  authorization_pending: AuthorizationPendingError,
  expired_token: ExpiredTokenError,
  access_denied: AccessDeniedError,
  invalid_grant: InvalidGrantError,
  invalid_client: InvalidClientError,
};

/** The error for an OAuth error body (RFC 6749 section 5.2, RFC 8628 section 3.5). */
export function oauthError(body: Record<string, unknown>): OAuthError {
  const code = String(body.error);
  const description =
    typeof body.error_description === "string" && body.error_description
      ? body.error_description
      : undefined;
  if (code === "slow_down") {
    const interval = typeof body.interval === "number" ? body.interval : undefined;
    return new SlowDownError(code, description, interval);
  }
  const ErrorClass = OAUTH_ERRORS[code] ?? OAuthError;
  return new ErrorClass(code, description);
}

/**
 * The error code of an error body: an RFC 9457 problem's `type` (a bare code
 * or a URI whose last part is the code) or, as a fallback, `detail`.
 */
export function problemCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  for (const key of ["type", "detail"]) {
    const value = record[key];
    if (typeof value === "string" && value && value !== "about:blank") {
      const parts = value.replace(/\/+$/, "").split("/");
      return parts[parts.length - 1];
    }
  }
  return undefined;
}

/** Seconds to wait from a `Retry-After` header: delta seconds or an HTTP date. */
export function retryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const when = Date.parse(trimmed);
  if (Number.isNaN(when)) {
    return undefined;
  }
  return Math.max(0, (when - now) / 1000);
}

/** The error for an error answer from a `/public/v1` route. */
export function apiError(status: number, body: unknown, retryAfterHeader: string | null): Error {
  if (status === 401) {
    return new WiggleAuthenticationError("the API refused the access token");
  }
  if (status === 403) {
    const code = problemCode(body);
    if (code === "plan_required") {
      return new PlanRequiredError(code);
    }
    if (code === "scope_required") {
      return new ScopeRequiredError(code);
    }
    return new WiggleForbiddenError(code);
  }
  if (status === 429) {
    return new WiggleRateLimitError(retryAfter(retryAfterHeader));
  }
  if (status >= 500) {
    return new WiggleConnectionError(`server error ${status}`);
  }
  return new WiggleResponseError(`unexpected answer ${status}`, status);
}
