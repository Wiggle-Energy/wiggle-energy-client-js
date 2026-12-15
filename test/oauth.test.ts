import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AccessDeniedError,
  ALL_SCOPES,
  AuthorizationPendingError,
  type DeviceAuthorization,
  ExpiredTokenError,
  InvalidClientError,
  InvalidGrantError,
  isAuthenticationFailure,
  SlowDownError,
  TokenAuth,
  type TokenSet,
  WiggleOAuth,
  WiggleRateLimitError,
} from "../src/index.ts";
import { mockFetch } from "./helpers.ts";

const DEVICE_ANSWER = {
  device_code: "device-1",
  user_code: "BQRK-FRLW",
  verification_uri: "https://staging.example/link",
  verification_uri_complete: "https://staging.example/link?code=BQRK-FRLW",
  expires_in: 600,
  interval: 5,
};

const TOKEN_ANSWER = {
  access_token: "access-1",
  token_type: "Bearer",
  expires_in: 900,
  refresh_token: "refresh-1",
  scope: "read readings:write",
};

function device(overrides: Partial<DeviceAuthorization> = {}): DeviceAuthorization {
  return {
    deviceCode: "device-1",
    userCode: "BQRK-FRLW",
    verificationUri: "https://staging.example/link",
    verificationUriComplete: null,
    expiresIn: 600,
    interval: 5,
    ...overrides,
  };
}

test("the device flow asks for the scopes with the client ID at the chosen base URL", async () => {
  const { fetch, calls } = mockFetch([{ json: DEVICE_ANSWER }]);
  const oauth = new WiggleOAuth({
    fetch,
    baseUrl: "https://api.staging.example/",
    clientId: "home-assistant",
    clientName: "test/1.0",
  });

  const started = await oauth.startDeviceAuthorization(ALL_SCOPES);

  assert.equal(started.userCode, "BQRK-FRLW");
  assert.equal(started.verificationUriComplete, "https://staging.example/link?code=BQRK-FRLW");
  assert.equal(calls[0]?.url, "https://api.staging.example/oauth/device_authorization");
  const form = new URLSearchParams(calls[0]?.body);
  assert.equal(form.get("client_id"), "home-assistant");
  assert.equal(form.get("scope"), "read readings:write");
  assert.equal(calls[0]?.headers["x-wiggle-client"], "test/1.0");
});

test("the defaults are the production API and the library's own client ID", () => {
  const oauth = new WiggleOAuth();
  assert.equal(oauth.baseUrl, "https://api.wiggle.energy");
  assert.equal(oauth.clientId, "wiggle-energy-client");
});

test("polling waits, slows down when asked and returns the tokens", async () => {
  const { fetch, calls } = mockFetch([
    { status: 400, json: { error: "authorization_pending" } },
    { status: 400, json: { error: "slow_down" } },
    { status: 429, headers: { "Retry-After": "30" } },
    { json: TOKEN_ANSWER },
  ]);
  const waits: number[] = [];
  let clock = 0;
  const oauth = new WiggleOAuth({ fetch });

  const tokens = await oauth.waitForDeviceToken(device(), {
    now: () => clock,
    sleep: async (ms) => {
      waits.push(ms);
      clock += ms;
    },
  });

  assert.deepEqual(waits, [5000, 5000, 10000, 30000]);
  assert.equal(tokens.accessToken, "access-1");
  assert.deepEqual(tokens.scopes, ["read", "readings:write"]);
  assert.equal(
    new URLSearchParams(calls[0]?.body).get("grant_type"),
    "urn:ietf:params:oauth:grant-type:device_code",
  );
});

test("a denied code and an expired code end the wait", async () => {
  const denied = new WiggleOAuth({
    fetch: mockFetch([{ status: 400, json: { error: "access_denied" } }]).fetch,
  });
  await assert.rejects(
    denied.waitForDeviceToken(device(), { sleep: async () => {} }),
    AccessDeniedError,
  );

  let clock = 0;
  const pending = new WiggleOAuth({
    fetch: mockFetch([{ status: 400, json: { error: "authorization_pending" } }]).fetch,
  });
  await assert.rejects(
    pending.waitForDeviceToken(device({ expiresIn: 5 }), {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    }),
    ExpiredTokenError,
  );
});

test("one poll throws the device-flow errors as their own classes", async () => {
  const oauth = new WiggleOAuth({
    fetch: mockFetch([
      { status: 400, json: { error: "authorization_pending" } },
      { status: 400, json: { error: "slow_down", interval: 12 } },
    ]).fetch,
  });
  await assert.rejects(oauth.pollDeviceToken(device()), AuthorizationPendingError);
  await assert.rejects(oauth.pollDeviceToken(device()), (error: unknown) => {
    assert.ok(error instanceof SlowDownError);
    assert.equal(error.interval, 12);
    return true;
  });
});

test("a refused refresh means the household must connect again", async () => {
  const oauth = new WiggleOAuth({
    fetch: mockFetch([
      { status: 400, json: { error: "invalid_grant" } },
      { status: 401, json: { error: "invalid_client" } },
    ]).fetch,
  });
  const grant = await oauth.refresh("refresh-1").catch((error: unknown) => error);
  assert.ok(grant instanceof InvalidGrantError);
  assert.ok(isAuthenticationFailure(grant));
  const client = await oauth.refresh("refresh-1").catch((error: unknown) => error);
  assert.ok(client instanceof InvalidClientError);
  assert.ok(isAuthenticationFailure(client));
});

test("revocation posts the token and the client ID", async () => {
  const { fetch, calls } = mockFetch([{ json: {} }]);
  await new WiggleOAuth({ fetch }).revoke("refresh-1");
  assert.equal(calls[0]?.url, "https://api.wiggle.energy/oauth/revoke");
  const form = new URLSearchParams(calls[0]?.body);
  assert.equal(form.get("token"), "refresh-1");
  assert.equal(form.get("client_id"), "wiggle-energy-client");
});

test("a rate-limited token call gives Retry-After", async () => {
  const oauth = new WiggleOAuth({
    fetch: mockFetch([{ status: 429, headers: { "Retry-After": "7" } }]).fetch,
  });
  await assert.rejects(oauth.refresh("refresh-1"), (error: unknown) => {
    assert.ok(error instanceof WiggleRateLimitError);
    assert.equal(error.retryAfter, 7);
    return true;
  });
});

test("token auth refreshes once near expiry, rotates and stores the new set", async () => {
  const now = 1_000_000;
  const { fetch, calls } = mockFetch([
    { json: { ...TOKEN_ANSWER, access_token: "access-2", refresh_token: "refresh-2" } },
  ]);
  const stored: TokenSet[] = [];
  const auth = new TokenAuth(
    new WiggleOAuth({ fetch }),
    {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: new Date(now + 30_000),
      scopes: ["read"],
    },
    (tokens) => {
      stored.push(tokens);
    },
    () => now,
  );

  const [first, second] = await Promise.all([auth.getAccessToken(), auth.getAccessToken()]);

  assert.equal(first, "access-2");
  assert.equal(second, "access-2");
  assert.equal(calls.length, 1);
  assert.equal(new URLSearchParams(calls[0]?.body).get("refresh_token"), "refresh-1");
  assert.equal(stored[0]?.refreshToken, "refresh-2");
  assert.equal(auth.tokens.refreshToken, "refresh-2");
});
