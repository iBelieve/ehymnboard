import { vi } from "vitest";

/** A healthchecks.io ping the Worker sent. */
export interface Ping {
  url: string;
  body: string;
}

/**
 * What healthchecks.io takes for the tests' checks (each
 * https://hc-ping.com/<one path segment>): the check's URL for success, or
 * with /log, /fail, /start or an exit status. It answers anything else (such
 * as /failure) 400, so a ping it would refuse never reaches a check.
 */
const ACCEPTED = /^https:\/\/hc-ping\.com\/[^/?#]+(?:\/(?:log|fail|start|\d{1,3}))?$/;

/**
 * Stubs fetch (healthcheck pings are the only outbound requests) and
 * returns the list each ping healthchecks.io would take is added to. Empty
 * it with `length = 0`.
 */
export function recordPings(): Ping[] {
  const pings: Ping[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (!ACCEPTED.test(url)) {
      return Promise.resolve(new Response("invalid url format", { status: 400 }));
    }
    pings.push({ url, body: typeof init?.body === "string" ? init.body : "" });
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  return pings;
}
