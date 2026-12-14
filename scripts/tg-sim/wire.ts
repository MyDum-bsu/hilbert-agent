const TELEGRAM_ORIGIN = "https://api.telegram.org";
const LOOPBACK_HOST = "127.0.0.1";
const WIRE_STATE_KEY = Symbol.for("hilbert.tg-sim.telegram-wire");

export class TelegramSimWireError extends Error {
  readonly code = "E_TG_SIM_WIRE_UNSAFE";

  constructor(message: string) {
    super(message);
    this.name = "TelegramSimWireError";
  }
}

type WireState = {
  readonly target: URL;
  readonly originalFetch: typeof fetch;
};

type WireGlobal = typeof globalThis & {
  [WIRE_STATE_KEY]?: WireState;
};

function fail(message: string): never {
  throw new TelegramSimWireError(message);
}

export function validateLoopbackApiUrl(value: string | undefined): URL {
  if (!value) fail("TG_SIM_API_URL is required and must use http://127.0.0.1");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail("TG_SIM_API_URL is not a valid URL");
  }
  if (url.protocol !== "http:")
    fail("TG_SIM_API_URL must use plain loopback http");
  if (url.hostname !== LOOPBACK_HOST)
    fail("TG_SIM_API_URL must use 127.0.0.1 exactly");
  if (url.username || url.password)
    fail("TG_SIM_API_URL must not contain credentials");
  if (url.search) fail("TG_SIM_API_URL must not contain a query string");
  if (url.hash) fail("TG_SIM_API_URL must not contain a fragment");
  return url;
}

function joinPath(prefix: string, suffix: string): string {
  const cleanPrefix = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  const cleanSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
  return `${cleanPrefix}${cleanSuffix}` || "/";
}

export function redirectedTelegramUrl(input: string | URL, target: URL): URL {
  const source = new URL(String(input));
  const redirected = new URL(target.toString());
  redirected.pathname = joinPath(target.pathname, source.pathname);
  redirected.search = source.search;
  redirected.hash = "";
  return redirected;
}

export function installTelegramSimWire(
  env: NodeJS.ProcessEnv = process.env,
): () => void {
  const target = validateLoopbackApiUrl(env.TG_SIM_API_URL);
  const globalWithWire = globalThis as WireGlobal;
  const existing = globalWithWire[WIRE_STATE_KEY];
  if (existing) {
    if (existing.target.toString() === target.toString())
      return () => undefined;
    fail("TG_SIM_API_URL cannot be changed after the wire is installed");
  }

  const originalFetch = globalThis.fetch;
  const state: WireState = { target, originalFetch };
  globalWithWire[WIRE_STATE_KEY] = state;

  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const sourceUrl = new URL(
      input instanceof Request ? input.url : String(input),
    );
    if (sourceUrl.origin !== TELEGRAM_ORIGIN) return originalFetch(input, init);
    const targetUrl = redirectedTelegramUrl(sourceUrl, state.target);
    if (targetUrl.hostname !== LOOPBACK_HOST)
      return Promise.reject(
        new TelegramSimWireError(
          "Telegram redirect escaped the loopback sandbox",
        ),
      );
    if (input instanceof Request) {
      return originalFetch(new Request(targetUrl, input), {
        ...init,
        redirect: "error",
      });
    }
    return originalFetch(targetUrl, { ...init, redirect: "error" });
  };

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (globalWithWire[WIRE_STATE_KEY] === state) {
      delete globalWithWire[WIRE_STATE_KEY];
      globalThis.fetch = originalFetch;
    }
  };
}

installTelegramSimWire();
