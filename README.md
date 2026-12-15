# wiggle-energy-client

A TypeScript client for Wiggle's public API. It connects with the OAuth device
flow (RFC 8628), keeps the tokens fresh, and reads a home's power, energy, costs
and prices. With the `readings:write` scope it also sends readings from the
household's own devices to Wiggle.

It has no runtime dependencies and uses the standard `fetch`, so it runs in
Node.js 20 or later, Deno, Bun and browsers. A Python library with
the same calls is at
[wiggle-energy-client-py](https://github.com/Wiggle-Energy/wiggle-energy-client-py).

## Status

Alpha: names and calls can change between versions. The library is not on npm.
Any `wiggle-energy-client` package there is not from Wiggle.

Wiggle's public API is also new, and it opens in steps. Until it is fully open,
`https://api.wiggle.energy` can refuse the default client ID, and can answer
404 to the rates, devices and readings calls.

## Install

Install the library from this repository:

```sh
npm install --allow-git=root github:Wiggle-Energy/wiggle-energy-client-js
```

npm 12 refuses packages from Git without `--allow-git=root`.

## Connect a home

Software connects with a code that a household owner approves in the Wiggle
app. Show the code and the link to the person, then wait for the approval.

```ts
import { ALL_SCOPES, TokenAuth, WiggleClient, WiggleOAuth } from "wiggle-energy-client";

const oauth = new WiggleOAuth({ clientName: "my-dashboard/1.0" });

const device = await oauth.startDeviceAuthorization(["read"]);
console.log(`Open ${device.verificationUriComplete ?? device.verificationUri}`);
console.log(`and check that Wiggle shows the code ${device.userCode}.`);

const tokens = await oauth.waitForDeviceToken(device);
```

`waitForDeviceToken` polls at the interval that the server gives, slows down
when the server asks, and throws `ExpiredTokenError` when the code expires or
`AccessDeniedError` when the owner denies it. Ask for `ALL_SCOPES` if your
software may need more access later, so that the owner approves once.

## Read the home

```ts
const auth = new TokenAuth(oauth, tokens, async (next) => {
  // The refresh token changes on every refresh. Store each new set:
  // an old refresh token no longer works.
  await saveTokens(next);
});
const client = new WiggleClient(auth, { clientName: "my-dashboard/1.0" });

const home = await client.getHome();
if (home.modified) {
  console.log(home.value.power.valueW, home.value.today.costGbp);
}

// Ask again with the ETag: an unchanged home answers "not modified".
const again = await client.getHome({ etag: home.etag ?? undefined });

const rates = await client.getRates();
```

Values are decimal strings, as the API sends them. A value that Wiggle does
not know is `null`, never zero. `getRates` gives only prices that the supplier
has published or that the tariff fixes: import, export where known, gas, and
the tariff names.

## Send readings

With the `readings:write` scope, declare each device once, then send its
readings. Wiggle keeps at most one reading of a measurement per minute, or per
five minutes for an energy register, so send the last value of each step.

```ts
import { DeviceKind, Measurement } from "wiggle-energy-client";

await client.declareDevice("home-battery", DeviceKind.BATTERY, "Battery");
const result = await client.sendReadings([
  { device: "home-battery", measurement: Measurement.SOC, observedAt: new Date(), value: 81.5 },
  {
    device: "home-battery",
    measurement: Measurement.POWER_W,
    observedAt: new Date(),
    value: -1200,
  },
]);
```

Power signs: grid power is positive for import, battery power is positive while
the battery charges, solar power is positive for generation, and an EV charger
or heat pump is positive while it uses power. Convert a sensor with the
opposite sign before you send its readings.

## Other deployments

The default API is `https://api.wiggle.energy`. For a test environment or a
deployment under another name, set `baseUrl` on both `WiggleOAuth` and
`WiggleClient`. Software that has its own client ID sets `clientId`; the
default is `wiggle-energy-client`.

```ts
const oauth = new WiggleOAuth({ baseUrl: "https://api.example.com", clientId: "my-software" });
const client = new WiggleClient(auth, { baseUrl: "https://api.example.com" });
```

## Errors

Every error extends `WiggleError`. `isAuthenticationFailure(error)` is true when
the household must connect again (a refused token, refresh or client ID).
`PlanRequiredError` and `ScopeRequiredError` mean the grant is valid but may not
use the route now. `WiggleRateLimitError` has `retryAfter` in seconds.
`WiggleConnectionError` covers network failures, timeouts and server errors.

## Development

```sh
npm ci
npm run lint
npm run typecheck
npm test        # Node.js 22.6 or later
npm run build
```

## Licence

Apache-2.0. See [LICENSE](LICENSE). "Wiggle" and the Wiggle logo are trademarks
of NRB Tech Ltd and are not covered by the licence.
