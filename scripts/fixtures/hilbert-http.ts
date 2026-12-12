import assert from "node:assert/strict";
import { isRecord } from "../../packages/guards/index.ts";

// Tests exercise the real request builders, without DNS, keys or network I/O.
export function offline(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return (input, init) =>
    Promise.resolve(
      handler(
        input instanceof Request ? input.url : input.toString(),
        init ?? {},
      ),
    );
}

export function requestBody(init?: RequestInit) {
  assert.ok(typeof init?.body === "string");
  const body: unknown = JSON.parse(init.body);
  assert.ok(isRecord(body));
  return body;
}
