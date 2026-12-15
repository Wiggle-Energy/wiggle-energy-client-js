import type { Fetch } from "../src/index.ts";

/** One request the mocked `fetch` received. */
export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** One answer the mocked `fetch` gives, in order. */
export interface Reply {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
  error?: Error;
}

/** A `fetch` that answers from a list and records each call. */
export function mockFetch(replies: Reply[]): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...replies];
  const fetcher: Fetch = async (input, init = {}) => {
    calls.push({
      url: input,
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: typeof init.body === "string" ? init.body : undefined,
    });
    const reply = queue.shift();
    if (!reply) {
      throw new Error(`unexpected request ${init.method ?? "GET"} ${input}`);
    }
    if (reply.error) {
      throw reply.error;
    }
    const status = reply.status ?? 200;
    const body =
      reply.json === undefined || status === 204 || status === 304
        ? null
        : JSON.stringify(reply.json);
    return new Response(body, { status, headers: reply.headers });
  };
  return { fetch: fetcher, calls };
}

/** A token source that always gives the same access token. */
export const staticToken = { getAccessToken: async () => "access-1" };
