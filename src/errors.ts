/**
 * Errors this library throws. The names and the hierarchy follow the Python
 * `wiggle-energy-client` library, so that code can be ported between the two.
 */

/** Base class of every error this library throws. */
export class WiggleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The API did not answer, timed out, or answered with a server error. */
export class WiggleConnectionError extends WiggleError {}

/** The API answered with something this client cannot read. */
export class WiggleResponseError extends WiggleError {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

/**
 * The API refused a batch of readings as a whole (400, 413 or 422). Sending
 * the same batch again gets the same answer, so drop it.
 */
export class ReadingsRejectedError extends WiggleResponseError {
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message, status);
    this.code = code;
  }
}

/**
 * Wiggle refused a device declaration (409 or 422). `code` is
 * `too_many_devices`, `history_unavailable` or, for a 422, `invalid_device`.
 */
export class DeviceRefusedError extends WiggleResponseError {
  readonly code: string;

  constructor(code: string, status: number) {
    super(`Wiggle refused the device: ${code}`, status);
    this.code = code;
  }
}

/** The home has no device with this key (404 `not_found`). */
export class DeviceNotFoundError extends WiggleResponseError {}

/** The credentials are no longer valid: the household must connect again. */
export class WiggleAuthenticationError extends WiggleError {}

/** The grant is valid, but it may not use this route now (HTTP 403). */
export class WiggleForbiddenError extends WiggleError {
  readonly code: string | undefined;

  constructor(code?: string, message?: string) {
    super(message ?? code ?? "forbidden");
    this.code = code;
  }
}

/**
 * The home is not on a plan that includes the public API (`plan_required`).
 * The grant stays valid, and calls work again when the plan returns.
 */
export class PlanRequiredError extends WiggleForbiddenError {}

/** The grant does not include the scope this route needs (`scope_required`). */
export class ScopeRequiredError extends WiggleForbiddenError {}

/** Too many requests (HTTP 429). Wait `retryAfter` seconds, if it is known. */
export class WiggleRateLimitError extends WiggleError {
  readonly retryAfter: number | undefined;

  constructor(retryAfter?: number) {
    super(retryAfter ? `rate limited, retry after ${retryAfter} s` : "rate limited");
    this.retryAfter = retryAfter;
  }
}

/** An OAuth error answer from the token or device authorization endpoint. */
export class OAuthError extends WiggleError {
  readonly code: string;
  readonly description: string | undefined;

  constructor(code: string, description?: string) {
    super(description ? `${code}: ${description}` : code);
    this.code = code;
    this.description = description;
  }
}

/** Base class of the device-flow poll answers (RFC 8628 section 3.5). */
export class DeviceFlowError extends OAuthError {}

/** The household has not approved or denied the code yet: poll again. */
export class AuthorizationPendingError extends DeviceFlowError {}

/** The client polled too fast: add 5 seconds to the interval (or use `interval`). */
export class SlowDownError extends DeviceFlowError {
  readonly interval: number | undefined;

  constructor(code: string, description?: string, interval?: number) {
    super(code, description);
    this.interval = interval;
  }
}

/** The device code expired before approval: start again with a new code. */
export class ExpiredTokenError extends DeviceFlowError {}

/** The household denied the code. */
export class AccessDeniedError extends DeviceFlowError {}

/**
 * The refresh token or device code is not valid (revoked, used or expired):
 * the household must connect again. It is an `OAuthError`; check for it with
 * `isAuthenticationFailure`, which also covers `WiggleAuthenticationError`.
 */
export class InvalidGrantError extends OAuthError {}

/** The API does not know this client ID. */
export class InvalidClientError extends OAuthError {}

/** Whether an error means that the household must connect again. */
export function isAuthenticationFailure(error: unknown): boolean {
  return (
    error instanceof WiggleAuthenticationError ||
    error instanceof InvalidGrantError ||
    error instanceof InvalidClientError
  );
}
