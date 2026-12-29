import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
  createExplorerDatasetClient, decodeStrictJson, detailUrl, EXPLORER_MAX_RESPONSE_BYTES, explorerWebUrl, isStrictJsonText, searchUrl,
} from "../src/index.ts";
import type { ExplorerHttpRequest } from "../src/index.ts";
import { eligible, harness, jsonHeaders, page, ref, respond, searchInput, T } from "./explorer-fixtures.ts";
import { isDeepFrozen } from "./fixtures.ts";

const transport = (failure: string, retryable: boolean) => ({ kind: "transport", failure, retryable });

test("exact request construction and encoding", async () => {
  assert.equal(searchUrl("testnet", "demo", 10), "https://explorer.veraanchor.com/v1/datasets?network=testnet&q=demo&visibility=public&limit=10");
  assert.equal(searchUrl("mainnet", "a !%_&+", 1), "https://explorer.veraanchor.com/v1/datasets?network=mainnet&q=a+%21%25_%26%2B&visibility=public&limit=1");
  assert.equal(detailUrl("mainnet", "A:b"), "https://explorer.veraanchor.com/v1/datasets/A%3Ab?network=mainnet");
  assert.equal(explorerWebUrl("mainnet", "A:b"), "https://veraanchor.com/datasets/A%3Ab?network=mainnet");

  const h = harness({ body: page() });
  await h.client.search(searchInput());
  await h.client.search(searchInput({ q: "a/../b?x=1#f", limit: 3 }));
  const d = harness({ body: eligible() });
  await d.client.resolve(ref());
  assert.deepEqual(h.calls.map((c) => c.request), [
    { operation: "search", method: "GET", url: "https://explorer.veraanchor.com/v1/datasets?network=testnet&q=demo&visibility=public&limit=10",
      accept: "application/json", network: "testnet", maxResponseBytes: 524288, timeoutMs: 3000 },
    { operation: "search", method: "GET", url: "https://explorer.veraanchor.com/v1/datasets?network=testnet&q=a%2F..%2Fb%3Fx%3D1%23f&visibility=public&limit=3",
      accept: "application/json", network: "testnet", maxResponseBytes: 524288, timeoutMs: 3000 },
  ]);
  assert.equal(d.calls[0]?.request.url, "https://explorer.veraanchor.com/v1/datasets/demo?network=testnet");
  for (const c of [...h.calls, ...d.calls]) {
    assert.ok(isDeepFrozen(c.request));
    assert.deepEqual(Object.keys(c.request).sort(), ["accept", "maxResponseBytes", "method", "network", "operation", "timeoutMs", "url"]);
  }
});

test("caller cannot inject origin, URL, headers, fetch or credentials", async () => {
  const h = harness({ body: page() });
  for (const extra of [{ origin: "https://evil.example" }, { url: "x" }, { headers: {} }, { fetch: () => 0 }, { cursor: "YWJj" }, { credentials: "include" }]) {
    const r = await h.client.search(searchInput(extra));
    assert.deepEqual(r, { kind: "invalid_input", error: { code: "unknown_field", field: null } });
    const d = await h.client.resolve(ref(extra));
    assert.equal(d.kind, "invalid_input");
  }
  for (const k of ["../x", "a..b", "metrics", "%2F", "x".repeat(257)]) {
    assert.equal((await h.client.resolve(ref({ datasetKey: k }))).kind, "invalid_input");
  }
  assert.equal((await h.client.resolve(ref({ datasetVersionId: "v1" }))).kind, "invalid_input");
  assert.equal(h.calls.length, 0);
});

test("redirects and final-URL changes are rejected", async () => {
  const cases: [Parameters<typeof respond>[1], string][] = [
    [{ redirected: true }, "redirect_denied"],
    [{ redirected: "no" as unknown as boolean }, "response_malformed"],
    [{ finalUrl: "https://explorer.veraanchor.com/v1/datasets/demo?network=mainnet" }, "final_url_mismatch"],
    [{ finalUrl: "https://evil.example/v1/datasets/demo?network=testnet" }, "final_url_mismatch"],
    [{ status: 302, headers: [["location", "https://evil.example/"]] }, "redirect_denied"],
    [{ status: 304 }, "redirect_denied"],
  ];
  for (const [reply, failure] of cases) {
    const h = harness({ body: eligible(), ...reply });
    assert.deepEqual(await h.client.resolve(ref()), transport(failure, false));
    assert.equal(h.calls.length, 1);
  }
});

test("status classification, zero retry, error bodies dropped", async () => {
  const cases: [number, "search" | "detail", unknown][] = [
    [404, "detail", { kind: "source", source: "explorer", layer: "client_gate", status: "not_found", reasonCode: "active_manifest_not_found" }],
    [404, "search", transport("list_unavailable", false)],
    [400, "detail", transport("upstream_rejected", false)],
    [401, "detail", transport("upstream_denied", false)],
    [403, "search", transport("upstream_denied", false)],
    [429, "detail", transport("rate_limited", true)],
    [408, "detail", transport("timeout", true)],
    [504, "search", transport("timeout", true)],
    [500, "detail", transport("http_unavailable", true)],
    [502, "detail", transport("http_unavailable", true)],
    [503, "search", transport("http_unavailable", true)],
    [501, "detail", transport("http_unavailable", false)],
    [505, "search", transport("http_unavailable", false)],
    [204, "detail", transport("unexpected_status", false)],
    [201, "search", transport("unexpected_status", false)],
  ];
  for (const [status, op, expected] of cases) {
    const h = harness({ status, body: { error: "LEAK_DIAGNOSTIC" }, headers: [["retry-after", "9"], ["content-type", "application/json"]] });
    const r = op === "detail" ? await h.client.resolve(ref()) : await h.client.search(searchInput());
    assert.deepEqual(r, expected, `${status} ${op}`);
    assert.equal(h.calls.length, 1, "exactly one dispatch");
    assert.equal(JSON.stringify(r).includes("LEAK_"), false);
    assert.ok(isDeepFrozen(r));
  }
});

test("non-JSON media, malformed UTF-8, BOM, duplicate keys and oversize bodies", async () => {
  const enc = new TextEncoder();
  const body = enc.encode(JSON.stringify(eligible()));
  const cases: [Parameters<typeof respond>[1], string][] = [
    [{ headers: [["content-type", "text/html"], ["x-hedera-network", "testnet"]], body }, "media_type_invalid"],
    [{ headers: [["x-hedera-network", "testnet"]], body }, "media_type_invalid"],
    [{ headers: [["content-type", "application/json"], ["content-type", "application/json"], ["x-hedera-network", "testnet"]], body }, "media_type_invalid"],
    [{ headers: [["content-type", "application/json; charset=latin1"], ["x-hedera-network", "testnet"]], body }, "media_type_invalid"],
    [{ body: new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]) }, "encoding_invalid"],
    [{ body: new Uint8Array([0x7b, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x3a, 0x31, 0x7d]) }, "encoding_invalid"],
    [{ body: new Uint8Array([0xef, 0xbb, 0xbf, ...body]) }, "encoding_invalid"],
    [{ body: "{\"dataset_key\":\"demo\",\"dataset_key\":\"Demo\"}" }, "json_invalid"],
    [{ body: "{\"a\":{\"k\":1,\"\\u006b\":2}}" }, "json_invalid"],
    [{ body: "{\"a\":1,}" }, "json_invalid"],
    [{ body: "" }, "json_invalid"],
    [{ body: "{\"a\":1} trailing" }, "json_invalid"],
    [{ body: "[".repeat(70) + "]".repeat(70) }, "json_invalid"],
    [{ body: new Uint8Array(EXPLORER_MAX_RESPONSE_BYTES + 1) }, "response_too_large"],
  ];
  for (const [reply, failure] of cases) {
    const h = harness(reply);
    assert.deepEqual(await h.client.resolve(ref()), transport(failure, false), failure);
  }
  // At the cap the size check passes and strict parsing decides.
  const pad = JSON.stringify(eligible());
  const atCap = pad + " ".repeat(EXPLORER_MAX_RESPONSE_BYTES - pad.length);
  assert.equal((await harness({ body: atCap }).client.resolve(ref())).kind, "resolution");
  assert.equal((await harness({ headers: [["Content-Type", "Application/JSON"], ["X-Hedera-Network", "testnet"]], body: eligible() }).client.resolve(ref())).kind, "resolution");
});

test("strict JSON scanner accepts valid JSON and never claims more than it checks", () => {
  for (const ok of ["{}", "[]", "0", "-1.5e+3", "\"\\u00e9\\n\"", "{\"a\":[1,{\"b\":null}],\"c\":true}", " { \"a\" : 1 } "]) {
    assert.equal(isStrictJsonText(ok), true, ok);
  }
  for (const bad of ["01", "+1", "1.", ".5", "NaN", "'a'", "{a:1}", "\"\t\"", "\"\\x\"", "\"\\u12\"", "[1 2]", "{\"a\" 1}", "tru", "nul"]) {
    assert.equal(isStrictJsonText(bad), false, bad);
  }
  assert.deepEqual(decodeStrictJson(new TextEncoder().encode("{\"__proto__\":1}")), { ok: true, value: JSON.parse("{\"__proto__\":1}") });
});

test("transport failures, throws and malformed replies map to sanitized outcomes", async () => {
  const cases: [unknown, string, boolean][] = [
    [{ kind: "failure", failure: "timeout" }, "timeout", true],
    [{ kind: "failure", failure: "connection_failed" }, "connection_failed", true],
    [{ kind: "failure", failure: "too_large" }, "response_too_large", false],
    [{ kind: "failure", failure: "redirect_denied" }, "redirect_denied", false],
    [{ kind: "failure", failure: "address_denied" }, "egress_denied", false],
    [{ kind: "failure", failure: "tls_failed" }, "egress_denied", false],
    [{ kind: "failure", failure: "LEAK_X" }, "response_malformed", false],
    [{ kind: "failure", failure: "timeout", detail: "LEAK_X" }, "response_malformed", false],
    [null, "response_malformed", false],
    [{ kind: "response" }, "response_malformed", false],
  ];
  for (const [reply, failure, retryable] of cases) {
    const h = harness(() => reply);
    assert.deepEqual(await h.client.resolve(ref()), transport(failure, retryable));
  }
  const thrower = harness(() => { throw new Error("LEAK_STACK"); });
  assert.deepEqual(await thrower.client.resolve(ref()), transport("transport_failed", false));
  const extra = harness((req) => ({ ...respond(req, { body: eligible() }), url: "LEAK" }));
  assert.deepEqual(await extra.client.resolve(ref()), transport("response_malformed", false));
  const getter = harness((req) => {
    const r = respond(req, { body: eligible() });
    return Object.defineProperty({ ...r }, "status", { get() { throw new Error("LEAK"); }, enumerable: true });
  });
  assert.deepEqual(await getter.client.resolve(ref()), transport("response_malformed", false));
  const subclass = harness((req) => ({ ...respond(req), body: Buffer.from(JSON.stringify(eligible())) }));
  assert.deepEqual(await subclass.client.resolve(ref()), transport("response_malformed", false));
  const badHeaders = harness((req) => ({ ...respond(req, { body: eligible() }), headers: [["x-hedera-network", 1]] }));
  assert.deepEqual(await badHeaders.client.resolve(ref()), transport("response_malformed", false));
  const many = harness((req) => ({ ...respond(req, { body: eligible() }), headers: [...jsonHeaders(), ...Array.from({ length: 130 }, () => ["x", "y"])] }));
  assert.deepEqual(await many.client.resolve(ref()), transport("response_malformed", false));
});

test("cancellation before dispatch, in flight and ignored by transport; zero retry", async () => {
  const pre = harness({ body: eligible() });
  const ac = new AbortController();
  ac.abort();
  assert.deepEqual(await pre.client.resolve(ref(), ac.signal), { kind: "cancelled" });
  assert.deepEqual(await pre.client.search(searchInput(), ac.signal), { kind: "cancelled" });
  assert.equal(pre.calls.length, 0);

  const flight = new AbortController();
  const h = harness((req, signal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")));
    void req;
  }));
  const p = h.client.resolve(ref(), flight.signal);
  await Promise.resolve();
  flight.abort();
  assert.deepEqual(await p, { kind: "cancelled" });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.signal.aborted, true);
  assert.notEqual(h.calls[0]?.signal, flight.signal, "transport sees a client-owned signal");

  const late = new AbortController();
  const ignoring = harness((req) => { late.abort(); return respond(req, { body: eligible() }); });
  assert.deepEqual(await ignoring.client.resolve(ref(), late.signal), { kind: "cancelled" });
  assert.equal(ignoring.clockCalls, 0, "no receipt recorded for a cancelled read");

  assert.deepEqual(await h.client.resolve(ref(), "signal" as never), { kind: "invalid_input", error: { code: "wrong_type", field: "signal" } });
});

const operations = [
  { name: "resolve", body: eligible(), run: (h: ReturnType<typeof harness>, s?: AbortSignal) => h.client.resolve(ref(), s), ok: "resolution" },
  { name: "resolvePublication", body: eligible(), run: (h: ReturnType<typeof harness>, s?: AbortSignal) => h.client.resolvePublication(ref(), s), ok: "publication_resolution" },
  { name: "search", body: page(), run: (h: ReturnType<typeof harness>, s?: AbortSignal) => h.client.search(searchInput(), s), ok: "search_results" },
];

test("abort right after send resolves is cancelled with one send, no receipt and no facts", async () => {
  for (const op of operations) {
    const h = harness({ body: op.body });
    const ctl = new AbortController();
    const p = op.run(h, ctl.signal);
    queueMicrotask(() => ctl.abort());
    assert.deepEqual(await p, { kind: "cancelled" }, op.name);
    assert.equal(h.calls.length, 1);
    assert.equal(h.clockCalls, 0);
  }
});

test("abort at any microtask before publication is cancelled", async () => {
  // Runs op while counting microtask turns; aborts at turn abortAt and reports the turn the result was observed.
  const trace = async (op: (typeof operations)[number], abortAt: number) => {
    const ctl = new AbortController();
    let turn = 0;
    let seen: number | undefined;
    const p = op.run(harness({ body: op.body }), ctl.signal).then((r) => { seen = turn; return r; });
    while (seen === undefined) {
      if (turn === abortAt) ctl.abort();
      await Promise.resolve();
      turn++;
      assert.ok(turn < 1000);
    }
    return { kind: (await p).kind, seen };
  };
  for (const op of operations) {
    const base = await trace(op, -1);
    assert.equal(base.kind, op.ok);
    assert.ok(base.seen >= 4, `several turns exist to abort in: ${base.seen}`);
    // The operation's promise settles in turn base.seen, before that turn's abort point; every earlier abort must win.
    for (let n = 0; n < base.seen; n++)assert.equal((await trace(op, n)).kind, "cancelled", `${op.name} turn ${n} of ${base.seen}`);
  }
});

test("abort during body processing or receipt, or hidden by another listener, never yields success", async () => {
  for (const op of operations) {
    // Synchronous abort while the reply is copied, after the check that follows send.
    const during = new AbortController();
    const copying = harness((req) => new Proxy(respond(req, { body: op.body }), {
      getPrototypeOf: (t) => { during.abort(); return Reflect.getPrototypeOf(t); },
    }));
    assert.deepEqual(await op.run(copying, during.signal), { kind: "cancelled" }, op.name);
    assert.equal(during.signal.aborted, true);
    assert.equal(copying.clockCalls, 0);

    // Synchronous abort from the clock, after dispatch and before projection.
    const atClock = new AbortController();
    const made = createExplorerDatasetClient({
      transport: { send: async (req: ExplorerHttpRequest) => respond(req, { body: op.body }) },
      clock: { now: () => { atClock.abort(); return T; } }, networks: { testnet: true },
    });
    if (!made.ok) return assert.fail("client");
    const h = { client: made.value, calls: [], clockCalls: 0 };
    assert.deepEqual(await op.run(h, atClock.signal), { kind: "cancelled" }, op.name);

    // An earlier caller listener stops the event before the client's listener runs.
    const hidden = new AbortController();
    hidden.signal.addEventListener("abort", (e) => e.stopImmediatePropagation());
    const quiet = harness((req) => { hidden.abort(); return respond(req, { body: op.body }); });
    assert.deepEqual(await op.run(quiet, hidden.signal), { kind: "cancelled" }, op.name);
    assert.equal(quiet.clockCalls, 0);
  }
});

test("abort outranks a concurrent failure; without abort each failure keeps its own class", async () => {
  const replies: [unknown, unknown][] = [
    [{ kind: "failure", failure: "timeout" }, transport("timeout", true)],
    [{ kind: "failure", failure: "connection_failed" }, transport("connection_failed", true)],
    [null, transport("response_malformed", false)],
  ];
  for (const op of operations) {
    for (const [reply, expected] of replies) {
      assert.deepEqual(await op.run(harness(() => reply), new AbortController().signal), expected);
      const ctl = new AbortController();
      const p = op.run(harness(() => reply), ctl.signal);
      queueMicrotask(() => ctl.abort());
      assert.deepEqual(await p, { kind: "cancelled" });
    }
  }
});

// Cooperative transport over a body stream that never ends by itself. Each read stays pending until its signal
// aborts or the test ends it; there is no timeout to fall back on.
function pendingTransport(body: unknown) {
  const reads: { signal: AbortSignal; stream: ReadableStream<Uint8Array>; cancelled: boolean; settled: boolean; end(reply?: unknown): void }[] = [];
  const h = harness(async (req, signal) => {
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    let reply: unknown = respond(req, { body });
    const stream = new ReadableStream<Uint8Array>({ start: (c) => { ctl = c; }, cancel: () => { read.cancelled = true; } });
    const read = { signal, stream, cancelled: false, settled: false, end: (r?: unknown) => { if (r !== undefined) reply = r; ctl.close(); } };
    reads.push(read);
    const reader = stream.getReader();
    const stop = () => { void reader.cancel(); };
    signal.addEventListener("abort", stop, { once: true });
    try {
      await reader.read();
      if (signal.aborted) throw new Error("LEAK_ABORT");
      return reply;
    } finally {
      signal.removeEventListener("abort", stop);
      reader.releaseLock();
      read.settled = true;
    }
  });
  return { h, reads, active: () => reads.filter((r) => !r.settled).length };
}
const listeners = (s: AbortSignal) => getEventListeners(s, "abort").length;
const turns = async (n: number) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

test("abort reaches a pending read at once, even when another listener stops the event; other requests are unaffected", async () => {
  for (const op of operations) {
    for (const suppressed of [false, true]) {
      const label = `${op.name} suppressed=${suppressed}`;
      const { h, reads, active } = pendingTransport(op.body);
      const ctl = new AbortController(), other = new AbortController();
      if (suppressed) ctl.signal.addEventListener("abort", (e) => e.stopImmediatePropagation(), { once: true });
      const own = listeners(ctl.signal);
      let done = false;
      const p = op.run(h, ctl.signal).then((r) => { done = true; return r; });
      const q = op.run(h, other.signal);
      await turns(20);
      const [mine, theirs] = reads;
      if (mine === undefined || theirs === undefined) return assert.fail("two reads");
      assert.equal(active(), 2);
      assert.equal(done, false);

      ctl.abort(new Error("LEAK_REASON"));
      assert.equal(mine.signal.aborted, true, `${label}: propagated synchronously`);
      assert.equal(mine.cancelled, true, `${label}: reader cancelled`);
      assert.equal(String(mine.signal.reason).includes("LEAK_"), false, "caller reason stays private");
      assert.equal(theirs.signal.aborted, false);
      assert.deepEqual(await p, { kind: "cancelled" }, label);
      assert.equal(mine.settled, true, `${label}: read settled before the outcome`);
      assert.equal(mine.stream.locked, false);
      assert.equal(active(), 1);
      assert.equal(h.clockCalls, 0);
      assert.equal(listeners(mine.signal), 0);
      assert.equal(listeners(ctl.signal), suppressed ? 0 : own, "nothing left on the caller's signal");

      theirs.end();
      assert.equal((await q).kind, op.ok, `${label}: concurrent request completes`);
      assert.equal(active(), 0);
      assert.equal(listeners(theirs.signal) + listeners(other.signal), 0);
      other.abort();
      assert.equal(theirs.signal.aborted, false, "a completed request is unlinked");
      assert.equal(h.calls.length, 2);
    }
  }
});

test("suppressed abort at any turn after the body ends is cancelled with nothing left behind", async () => {
  for (const op of operations) {
    const at = async (n: number) => {
      const { h, reads, active } = pendingTransport(op.body);
      const ctl = new AbortController();
      ctl.signal.addEventListener("abort", (e) => e.stopImmediatePropagation());
      let settled = false;
      const p = op.run(h, ctl.signal).then((r) => { settled = true; return r; });
      await turns(20);
      reads[0]?.end();
      await turns(n);
      const before = settled;
      ctl.abort();
      const r = await p;
      assert.equal(active(), 0);
      assert.equal(listeners(ctl.signal), 1, "only the test's own listener");
      return { before, kind: r.kind };
    };
    let cancelledTurns = 0;
    for (let n = 0; ; n++) {
      assert.ok(n < 100);
      const r = await at(n);
      if (r.before) { assert.equal(r.kind, op.ok); break; }
      // The turn in which the promise settles but its reaction has not run is the only one that may keep success.
      if (r.kind === "cancelled") cancelledTurns++;
      else assert.equal((await at(n + 1)).before, true, `${op.name} turn ${n}`);
    }
    assert.ok(cancelledTurns >= 4, String(cancelledTurns));
  }
});

test("every terminal path unlinks the caller signal; failures keep their class while a read was pending", async () => {
  const cases: [unknown, unknown][] = [
    [{ kind: "failure", failure: "timeout" }, transport("timeout", true)],
    [{ kind: "failure", failure: "connection_failed" }, transport("connection_failed", true)],
    [null, transport("response_malformed", false)],
  ];
  for (const op of operations) {
    for (const [reply, expected] of cases) {
      const { h, reads, active } = pendingTransport(op.body);
      const ctl = new AbortController();
      const p = op.run(h, ctl.signal);
      await turns(20);
      reads[0]?.end(reply);
      assert.deepEqual(await p, expected);
      assert.equal(active(), 0);
      ctl.abort();
      assert.equal(reads[0]?.signal.aborted, false);
      assert.equal(listeners(ctl.signal), 0);
    }
    // Already aborted: no send, no link.
    const { h, reads } = pendingTransport(op.body);
    const s = AbortSignal.abort();
    assert.deepEqual(await op.run(h, s), { kind: "cancelled" });
    assert.equal(reads.length + listeners(s), 0);
  }
});
