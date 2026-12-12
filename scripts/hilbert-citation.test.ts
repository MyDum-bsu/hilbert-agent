import assert from "node:assert/strict";
import dns from "node:dns/promises";
import https, { type RequestOptions } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import test from "node:test";
import { probeCitation } from "../src/hilbert/citation-http.ts";

void test("citation HTTPS pins the entire DNS answer set and bounds the response without following redirects", async (t) => {
  const endpoint = "https://Example.org/Doc%2F1?a=1&b=2#section";
  const signal = new AbortController().signal;
  const ipv4 = { family: 4, address: "8.8.8.8" };
  const ipv6 = { family: 6, address: "2606:4700:4700::1111" };
  let answers = [ipv6, ipv4];
  let stalled = false;
  const resolver = t.mock.method(dns, "lookup", () =>
    stalled ? new Promise<never>(() => {}) : Promise.resolve(answers),
  );
  const requests: RequestOptions[] = [];
  let statusCode = 200;
  let headers: Record<string, string> = {
    "content-type": "text/html; charset=utf-8",
  };
  let body = Buffer.from("test");
  const client = t.mock.method(
    https,
    "request",
    (options: RequestOptions, onResponse: (stream: PassThrough) => void) => {
      requests.push(options);
      const req = new PassThrough();
      req.on("finish", () => {
        const res = Object.assign(new PassThrough(), { statusCode, headers });
        onResponse(res);
        if (!res.destroyed) res.end(body);
      });
      return req;
    },
  );
  syncBuiltinESMExports();
  try {
    const probe = () => probeCitation(endpoint, signal);
    for (const blocked of [[], [ipv4, { family: 6, address: "::1" }]]) {
      answers = blocked;
      assert.equal(await probe(), null);
    }
    assert.equal(requests.length, 0);
    answers = [ipv6, ipv4];
    assert.deepEqual(await probe(), { text: "test", html: true });
    assert.equal(resolver.mock.callCount(), 3);
    assert.deepEqual(resolver.mock.calls[2].arguments, [
      "example.org",
      { all: true },
    ]);
    const [wire] = requests;
    assert.equal(wire.host, ipv4.address);
    assert.equal(wire.servername, "example.org");
    assert.equal(wire.rejectUnauthorized, true);
    assert.equal(wire.agent, false);
    assert.equal(wire.path, "/Doc%2F1?a=1&b=2");
    assert.equal(wire.port, 443);
    assert.equal(wire.method, "GET");
    assert.ok(wire.headers && "Host" in wire.headers);
    assert.equal(wire.headers.Host, "example.org");
    assert.equal(wire.headers.Range, "bytes=0-196607");
    assert.equal(wire.headers["Accept-Encoding"], "identity");
    assert.doesNotMatch(
      Object.keys(wire.headers).join(" "),
      /authorization|cookie/iu,
    );

    answers = [ipv6];
    statusCode = 206;
    headers = { "content-type": "text/plain" };
    body = Buffer.alloc(192 * 1024 + 16, 97);
    const bounded = await probe();
    assert.ok(bounded && "text" in bounded && !bounded.html);
    assert.equal(bounded.text.length, 192 * 1024);
    assert.equal(requests.at(-1)?.host, ipv6.address);
    headers["content-encoding"] = "gzip";
    assert.equal(await probe(), null);
    headers = { "content-type": "image/jpeg" };
    assert.equal(await probe(), null);
    statusCode = 302;
    headers = { location: "https://example.org/new" };
    const before = requests.length;
    assert.deepEqual(await probe(), { redirect: headers.location });
    assert.equal(requests.length, before + 1);

    const stop = new AbortController();
    stalled = true;
    const pending = probeCitation(endpoint, stop.signal);
    stop.abort();
    await assert.rejects(pending, /deadline/u);
    assert.equal(requests.length, before + 1);
  } finally {
    client.mock.restore();
    resolver.mock.restore();
    syncBuiltinESMExports();
  }
});
