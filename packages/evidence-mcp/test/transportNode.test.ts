// The Explorer transport over fake lookups, connections, replies and time (05 rows 3-13, 53, 58, 59). No socket is opened.
// Each refusal has a valid neighbour. Real TLS and HTTP are in transportNodeTls.test.ts. All data here is synthetic.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import "./fixtures/source-client.ts";
import * as C from "../../evidence-client/src/index.ts";
import type { QualificationFlags } from "../src/tools.ts";
import { fakeNet, manualScheduler, tick } from "./fixtures/fakeNet.ts";
import type { Answers } from "./fixtures/fakeNet.ts";

const { createExplorerHttpTransport } = await import("../src/transportNode.ts");
const { composeCore } = await import("../src/serve.ts");

const ORIGIN = "https://explorer.veraanchor.com";
const V = "1a111111-2222-4333-8444-55555555555f";
const LIST = C.searchUrl("testnet", "demo", 10);
const DETAIL = C.detailUrl("testnet", "demo");
const JSON_HEADERS = { "content-type": "application/json", "x-hedera-network": "testnet" };
const enc = new TextEncoder();
const request = (over: object = {}): C.ExplorerHttpRequest => ({
  operation: "search", method: "GET", url: LIST, accept: "application/json", network: "testnet", maxResponseBytes: C.EXPLORER_MAX_RESPONSE_BYTES,
  timeoutMs: 3000, ...over,
}) as C.ExplorerHttpRequest;
const detail = (over: object = {}) => request({ operation: "detail", url: DETAIL, ...over });
const failed = (failure: string) => ({ kind: "failure", failure });

function rig(answers?: Answers | (() => Answers)) {
  const f = fakeNet(answers);
  const clock = manualScheduler();
  const pauses: number[] = [];
  const transport = createExplorerHttpTransport({ net: f.net, scheduler: clock, onRetryAfter: (ms) => { pauses.push(ms); } });
  return { ...f, clock, pauses, transport };
}
// Sends one request and waits until its connection was asked for.
async function open(r: ReturnType<typeof rig>, req = request(), signal = new AbortController().signal) {
  const before = r.calls.length;
  const result = r.transport.send(req, signal);
  result.catch(() => {});
  await tick();
  const x = r.calls[before];
  assert.ok(x !== undefined, "no connection");
  return { result, x };
}
const isIdle = (r: ReturnType<typeof rig>): void => { assert.deepEqual([r.live, r.clock.timers.size], [{ lookups: 0, agents: 0, requests: 0 }, 0]); };
const refused = (p: Promise<unknown>) => assert.rejects(p, { name: "Error", message: "explorer_reply_refused" });

// ---- What may be asked ----

test("rows 3-5: only the two public reads, exactly as the client builds them, pass; the rest is refused before any lookup", async () => {
  const r = rig();
  const list = (query: string) => `${ORIGIN}/v1/datasets?${query}`;
  const bad: object[] = [
    ...["http://explorer.veraanchor.com", "https://explorer.veraanchor.com:443", "https://explorer.veraanchor.com:8443", "https://u:p@explorer.veraanchor.com",
      "https://explorer.veraanchor.com.", "https://explorer.veraanchor.com.evil.example", "https://EXPLORER.veraanchor.com", "https://expl\u043erer.veraanchor.com",
      "https://127.0.0.1", "https://2130706433", "https://0x7f000001", "https://[::ffff:7f00:1]", "ftp://explorer.veraanchor.com", "https:explorer.veraanchor.com",
    ].flatMap((o) => [{ url: LIST.replace(ORIGIN, o) }, { operation: "detail", url: DETAIL.replace(ORIGIN, o) }]),
    ...[`${LIST}#x`, `${LIST}&cursor=1`, `${LIST}&q=other`, `${LIST}&`, ` ${LIST}`, `${LIST}\n`, LIST.replace("public", "private"), LIST.replace("/v1/", "/v1/../v1/"),
      LIST.replace("/v1/datasets", "/v1/datasets/"), LIST.replace("/v1/datasets", "/v2/datasets"), LIST.replace("limit=10", "limit=21"), LIST.replace("limit=10", "limit=0"),
      LIST.replace("limit=10", "limit=010"), LIST.replace("limit=10", "limit=1e1"), LIST.replace("demo", "%64emo"), LIST.replace("q=demo", "q="),
      list("q=demo&network=testnet&visibility=public&limit=10"), list("network=testnet"), "", null, 1, new URL(LIST),
    ].map((url) => ({ url })),
    ...["metrics", "demo/versions", "demo%2Fversions", "demo%252Fversions", "..", "%2e%2e", "a..b", "demo\\x", "", "__proto__", "%64emo", "demo%00", "a".repeat(257)]
      .map((key) => ({ operation: "detail", url: `${ORIGIN}/v1/datasets/${key}?network=testnet` })),
    { operation: "detail", url: `${DETAIL}&network=mainnet` }, { operation: "detail", url: DETAIL.replace("/v1/", "//v1/") },
    { operation: "detail", url: `${ORIGIN}/x/v1/datasets/demo?network=testnet` },
    { operation: "detail" }, { url: DETAIL }, { operation: "report" }, { method: "POST" }, { method: "get" }, { accept: "*/*" },
    { network: "mainnet" }, { network: "previewnet" }, { url: LIST.replace("testnet", "previewnet"), network: "previewnet" },
    { maxResponseBytes: C.EXPLORER_MAX_RESPONSE_BYTES + 1 }, { maxResponseBytes: 0 }, { maxResponseBytes: Number.NaN }, { timeoutMs: 3001 }, { timeoutMs: 0 },
    { timeoutMs: Number.NaN }, { timeoutMs: "3000" },
  ];
  for (const over of bad) assert.deepEqual(await r.transport.send(request(over), new AbortController().signal), failed("origin_denied"), JSON.stringify(over));
  assert.deepEqual([r.log, r.clock.set_], [[], []], "a refused request reached the host");
  const good = [
    request(), detail(), request({ url: C.searchUrl("mainnet", "demo", 20), network: "mainnet" }), detail({ url: C.detailUrl("mainnet", "A.b_c:d-1"), network: "mainnet" }),
    request({ url: C.searchUrl("testnet", "https://evil.example/?q=1&network=mainnet#\u00e9 \u4e2d+%2e", 1), timeoutMs: 0.5, maxResponseBytes: 1 }),
  ];
  for (const g of good) {
    const { x, result } = await open(r, g);
    assert.equal(ORIGIN + x.options.path, g.url);
    x.close();
    await result;
  }
  isIdle(r);
});

test("rows 6, 11: one fixed request: name, port, five headers, own agent, bundled roots and nothing from the caller", async () => {
  const r = rig({ v4: ["8.8.8.8", "1.1.1.1"], v6: ["2606:4700::1"] });
  const { x, result } = await open(r);
  const { lookup, agent, ...rest } = x.options;
  assert.deepEqual(rest, {
    protocol: "https:", host: "explorer.veraanchor.com", port: 443, method: "GET", path: "/v1/datasets?network=testnet&q=demo&visibility=public&limit=10",
    headers: {
      "Host": "explorer.veraanchor.com", "Accept": "application/json", "Accept-Encoding": "identity", "Cache-Control": "no-cache", "User-Agent": "vera-evidence-mcp",
    },
    autoSelectFamily: false, servername: "explorer.veraanchor.com", ca: ["BUNDLED-ROOT"], rejectUnauthorized: true,
    minVersion: "TLSv1.2", maxHeaderSize: 16384, insecureHTTPParser: false,
  });
  assert.equal(x.request.maxHeadersCount, 0);
  assert.ok(agent !== undefined);
  assert.deepEqual(r.log, ["resolver", "A explorer.veraanchor.com", "AAAA explorer.veraanchor.com", 'agent {"keepAlive":false,"maxCachedSessions":0}', "connect", "end"]);
  // Row 8: the connection gets one checked address, whatever name it asks for, and no second lookup happens.
  const given: unknown[] = [];
  lookup("elsewhere.example", { all: true }, (...a) => { given.push(a); });
  lookup("elsewhere.example", {}, (...a) => { given.push(a); });
  // Never inside the call: see the test on answering later.
  assert.deepEqual(given, []);
  await tick();
  assert.deepEqual(given, [[null, [{ address: "8.8.8.8", family: 4 }]], [null, "8.8.8.8", 4]]);
  // A connection that fails gives way to the next checked address: the same request in all else, with an agent of its own.
  for (const next of [{ address: "2606:4700::1", family: 6 }, { address: "1.1.1.1", family: 4 }]) {
    r.calls.at(-1)?.error("ECONNREFUSED");
    const { lookup: another, agent: own, ...same } = (r.calls.at(-1) as NonNullable<Call>).options;
    assert.deepEqual(same, rest);
    assert.notEqual(own, agent);
    const handed: unknown[] = [];
    another("explorer.veraanchor.com", {}, (...a) => { handed.push(a); });
    await tick();
    assert.deepEqual(handed, [[null, next.address, next.family]]);
    assert.deepEqual(r.live, { lookups: 1, agents: 1, requests: 1 });
  }
  assert.equal(r.log.filter((l) => l === "resolver").length, 1);
  r.calls.at(-1)?.close();
  assert.deepEqual(await result, failed("connection_failed"));
  assert.equal(r.calls.length, 3);
  isIdle(r);
});

// ---- Addresses ----

test("rows 7-8: one address that is not public refuses the whole answer, with no connection; each request looks up afresh", async () => {
  const bad: Answers[] = [
    { v4: ["127.0.0.1"] }, { v4: ["8.8.8.8", "10.0.0.1"] }, { v4: ["8.8.8.8"], v6: ["::1"] }, { v4: ["8.8.8.8"], v6: ["2606:4700::1", "fe80::1"] },
    { v4: ["169.254.169.254"] }, { v4: ["0.0.0.0"] }, { v6: ["::ffff:8.8.8.8"] }, { v4: ["8.8.8.8", "not an address"] }, { v4: ["2606:4700::1"] },
  ];
  for (const a of bad) {
    const r = rig(a);
    assert.deepEqual(await r.transport.send(request(), new AbortController().signal), failed("address_denied"), JSON.stringify(a));
    assert.equal(r.log.includes("connect"), false);
    isIdle(r);
  }
  for (const a of [{}, { v4: "ENOTFOUND", v6: "ENOTFOUND" }, { v4: [], v6: [] }, { v4: "ESERVFAIL", v6: ["2606:4700::1"] }, { v4: ["8.8.8.8"], v6: "ETIMEOUT" }] as Answers[]) {
    const r = rig(a);
    assert.deepEqual(await r.transport.send(request(), new AbortController().signal), failed("connection_failed"), JSON.stringify(a));
    assert.equal(r.log.includes("connect"), false);
    isIdle(r);
  }
  for (const a of [{ v4: ["8.8.8.8"] }, { v6: ["2606:4700::1"] }, { v4: "ENOTFOUND", v6: ["2606:4700::1"] }] as Answers[]) {
    const r = rig(a);
    const { x, result } = await open(r);
    x.close();
    await result;
  }
  let n = 0;
  const changing = rig(() => (n++ === 0 ? { v4: ["8.8.8.8"] } : { v4: ["192.168.0.1"] }));
  const first = await open(changing);
  first.x.respond(404);
  assert.equal((await first.result).kind, "response");
  assert.deepEqual(await changing.transport.send(request(), new AbortController().signal), failed("address_denied"));
  assert.equal(changing.calls.length, 1);
});

// ---- Connection faults ----

test("row 9: a peer that fails TLS is tls_failed; a connection that breaks is connection_failed, in every phase", async () => {
  const run = async (phase: "before" | "connect" | "secure", code: string) => {
    const r = rig();
    const { x, result } = await open(r);
    if (phase !== "before") x[phase]();
    x.error(code);
    x.close();
    const o = await result.catch((e: Error) => e.message);
    isIdle(r);
    return typeof o === "string" ? o : o.kind === "failure" ? o.failure : o.kind;
  };
  for (const code of ["ERR_TLS_CERT_ALTNAME_INVALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_HAS_EXPIRED", "EPROTO", "ERR_SSL_WRONG_VERSION_NUMBER"]) {
    assert.equal(await run("connect", code), "tls_failed", code);
  }
  for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT"]) for (const phase of ["before", "connect", "secure"] as const) assert.equal(await run(phase, code), "connection_failed", `${phase} ${code}`);
  assert.equal(await run("before", "ECONNREFUSED"), "connection_failed");
  assert.equal(await run("secure", "HPE_HEADER_OVERFLOW"), "too_large");
  assert.equal(await run("secure", "HPE_INVALID_CONSTANT"), "explorer_reply_refused");
});

// ---- Status and headers ----

test("rows 10, 13: anything but 200 hands over the status and headers, reads no body, follows nothing and closes", async () => {
  for (const status of [201, 204, 206, 301, 302, 304, 307, 308, 400, 401, 403, 404, 408, 429, 500, 502, 503, 504]) {
    const r = rig();
    const { x, result } = await open(r);
    x.respond(status, { "Location": "https://evil.example/", "Set-Cookie": "LEAK=1", "Content-Encoding": "gzip", "Age": "999", "Content-Length": "99999999" });
    assert.equal(x.data(enc.encode("body")), 0, "the body has a reader");
    const o = await result;
    assert.ok(o.kind === "response");
    assert.deepEqual({ ...o, headers: 0 }, { kind: "response", status, headers: 0, body: new Uint8Array(0), finalUrl: LIST, redirected: false });
    assert.equal(x.destroyed(), true);
    assert.equal(r.log.filter((l) => l === "connect" || l === "resolver").length, 2);
    isIdle(r);
  }
  // As the client classifies them.
  for (const [status, failure, retryable] of [[302, "redirect_denied", false], [401, "upstream_denied", false], [404, "list_unavailable", false], [429, "rate_limited", true], [503, "http_unavailable", true], [504, "timeout", true]] as const) {
    const r = rig();
    const made = C.createExplorerDatasetClient({ transport: r.transport, clock: { now: () => "2026-12-21T00:00:00.000Z" }, networks: { testnet: true } });
    assert.ok(made.ok);
    const result = made.value.search({ type: "dataset", network: "testnet", q: "demo" });
    await tick();
    r.calls[0]?.respond(status);
    assert.deepEqual(await result, { kind: "transport", failure, retryable });
  }
});

test("Retry-After: every 429 reports a pause of 60 s, or of more whole seconds when it names them; no other status does", async () => {
  const run = async (status: number, headers: [string, string][]) => {
    const r = rig();
    const { x, result } = await open(r);
    x.respond(status, headers);
    if (status === 200) x.end();
    await result;
    return r.pauses;
  };
  assert.deepEqual(await run(429, [["Retry-After", "120"]]), [120_000]);
  for (const v of ["61", "\t61 ", "061", "0".repeat(40) + "61"]) assert.deepEqual(await run(429, [["retry-after", v]]), [61_000], v);
  for (const v of [" 1 ", "59", "60", "0".repeat(20) + "5"]) assert.deepEqual(await run(429, [["retry-after", v]]), [60_000], v);
  for (const v of ["0", "-1", "1.5", "+5", "1e3", "", "abc", "Wed, 21 Oct 2026 07:28:00 GMT", "9".repeat(15), "9".repeat(40), "120, 120", "\u00a0120", "120\u00a0", "120\f", "\uff11\uff12\uff10"]) assert.deepEqual(await run(429, [["Retry-After", v]]), [60_000], v);
  assert.deepEqual(await run(429, [["Retry-After", "120"], ["Retry-After", "120"]]), [60_000]);
  assert.deepEqual(await run(429, []), [60_000]);
  for (const status of [200, 301, 503]) assert.deepEqual(await run(status, [["Retry-After", "120"]]), []);
});

test("a shared copy that is too old, or whose age cannot be read, is refused; so is any content coding", async () => {
  const run = async (req: C.ExplorerHttpRequest, headers: [string, string][]): Promise<string> => {
    const r = rig();
    const { x, result } = await open(r, req);
    x.respond(200, headers);
    x.data(enc.encode("{}"));
    x.end();
    const o = await result.then((v) => v.kind, (e: Error) => e.message);
    isIdle(r);
    return o;
  };
  const age = (value: string, control?: string): [string, string][] => [["Age", value], ...(control === undefined ? [] : [["Cache-Control", control] as [string, string]])];
  const ok: [C.ExplorerHttpRequest, [string, string][]][] = [
    [request(), []], [request(), [["Cache-Control", "public, max-age=0"]]], [request(), age("0")], [request(), age("29")], [detail(), age("59")],
    [request(), age("29", "public, max-age=30")], [detail(), age("9", "max-age=10")], [detail(), age("9", 'MAX-AGE="10"')], [request(), age("29", "public, max-age=600")],
    [request(), age("5", "public, stale-while-revalidate=1")], [request(), [["Content-Encoding", "identity"]]], [request(), [["Content-Encoding", "Identity"]]],
  ];
  for (const [req, h] of ok) assert.equal(await run(req, h), "response", JSON.stringify(h));
  const bad: [C.ExplorerHttpRequest, [string, string][]][] = [
    [request(), age("30")], [request(), age("59")], [detail(), age("60")], [detail(), age("10", "max-age=10")], [request(), age("30", "max-age=600")], [request(), age("0", "max-age=0")],
    ...["", "-1", "1.5", "abc", "1, 2", "1e1", "9".repeat(40)].map((v): [C.ExplorerHttpRequest, [string, string][]] => [request(), age(v)]),
    [request(), [["Age", "1"], ["age", "1"]]], [request(), age("1", "max-age=abc")], [request(), age("1", "max-age")], [request(), age("5", "max-age=600, max-age=5")],
    ...["gzip", "br", "deflate", "identity, gzip", ""].map((v): [C.ExplorerHttpRequest, [string, string][]] => [request(), [["Content-Encoding", v]]]),
    [request(), [["Content-Encoding", "identity"], ["content-encoding", "gzip"]]],
  ];
  for (const [req, h] of bad) assert.equal(await run(req, h), "explorer_reply_refused", JSON.stringify(h));

  // Age is decimal digits between optional spaces and tabs, and nothing else. The value is judged as it was received:
  // whitespace that is not HTTP's (0xa0, form feed and the like) is not removed first.
  for (const v of ["29", " 29", "29 ", "\t29 \t", "029", "0".repeat(40) + "29"]) assert.equal(await run(request(), age(v)), "response", JSON.stringify(v));
  for (const c of ["\u00a0", "\f", "\v", "\n", "\r", "\u2003", "\u2028", "\ufeff", "\0"]) {
    for (const v of [`${c}29`, `29${c}`, ` ${c}29`, `2${c}9`, c]) assert.equal(await run(request(), age(v)), "explorer_reply_refused", JSON.stringify(v));
    assert.equal(await run(request(), age("1", `max-age=${c}10`)), "explorer_reply_refused", JSON.stringify(c));
    assert.equal(await run(request(), age("1", `max-age=10${c}`)), "explorer_reply_refused", JSON.stringify(c));
  }
  for (const v of ["+29", "-0", "29.0", "2 9", "0x1d", "29s", "29;", "'29'", '"29"', "\uff12\uff19", "\u0662", "30", "0".repeat(40) + "30", "9007199254740992", "9".repeat(400)]) {
    assert.equal(await run(request(), age(v)), "explorer_reply_refused", JSON.stringify(v));
  }
  assert.equal(await run(request(), age("1", "public , max-age = 10 ")), "response");
});

// ---- Body ----

test("row 53: the size limit holds for a declared, an absent and a false length, exactly at the limit", async () => {
  const run = async (headers: Record<string, string>, chunks: number[], max: number) => {
    const r = rig();
    const { x, result } = await open(r, request({ maxResponseBytes: max }));
    x.respond(200, headers);
    for (const n of chunks) x.data(new Uint8Array(n).fill(7));
    const early = x.destroyed();
    x.end();
    const o = await result;
    isIdle(r);
    return { early, o: o.kind === "failure" ? o.failure : o.body.byteLength };
  };
  assert.deepEqual(await run({}, [4, 6], 10), { early: false, o: 10 });
  assert.deepEqual(await run({ "Content-Length": "10" }, [10], 10), { early: false, o: 10 });
  assert.deepEqual(await run({}, [], 10), { early: false, o: 0 });
  assert.deepEqual(await run({}, [4, 7, 1], 10), { early: true, o: "too_large" });
  assert.deepEqual(await run({ "Content-Length": "1" }, [11], 10), { early: true, o: "too_large" });
  assert.deepEqual(await run({ "Content-Length": "11" }, [], 10), { early: true, o: "too_large" });
  assert.deepEqual(await run({}, [C.EXPLORER_MAX_RESPONSE_BYTES, 1], C.EXPLORER_MAX_RESPONSE_BYTES), { early: true, o: "too_large" });
  assert.deepEqual(await run({}, [C.EXPLORER_MAX_RESPONSE_BYTES], C.EXPLORER_MAX_RESPONSE_BYTES), { early: false, o: C.EXPLORER_MAX_RESPONSE_BYTES });
});

test("a reply that stops early is connection_failed, and a complete one has the exact shape the client accepts", async () => {
  for (const cut of [(x: Awaited<ReturnType<typeof open>>["x"]) => x.abort("close"), (x: Awaited<ReturnType<typeof open>>["x"]) => x.abort("error"), (x: Awaited<ReturnType<typeof open>>["x"]) => x.close()]) {
    const r = rig();
    const { x, result } = await open(r);
    x.respond(200);
    x.data(enc.encode("{"));
    cut(x);
    assert.deepEqual(await result, failed("connection_failed"));
    isIdle(r);
  }
  const r = rig();
  const cutShort = await open(r);
  cutShort.x.respond(200, {}, false);
  cutShort.x.end();
  assert.deepEqual(await cutShort.result, failed("connection_failed"));
  const { x, result } = await open(r);
  x.respond(200, [["Content-Type", "application/json"], ["Set-Cookie", "a=1"], ["Set-Cookie", "b=2"]]);
  x.data(Buffer.from('{"a":'));
  x.data(Buffer.from("1}"));
  x.end();
  const o = await result;
  assert.deepEqual(o, {
    kind: "response", status: 200, headers: [["Content-Type", "application/json"], ["Set-Cookie", "a=1"], ["Set-Cookie", "b=2"]],
    body: enc.encode('{"a":1}'), finalUrl: LIST, redirected: false,
  });
  assert.ok(o.kind === "response" && Object.getPrototypeOf(o.body) === Uint8Array.prototype);
  isIdle(r);
});

// ---- Time and cancellation ----

type Rig = ReturnType<typeof rig>;
type Call = Rig["calls"][number] | undefined;
const STAGES: readonly [string, Answers, (x: Call) => void][] = [
  ["lookup", { stall: true }, () => {}], ["connect", { v4: ["8.8.8.8"] }, () => {}], ["handshake", { v4: ["8.8.8.8"] }, (x) => { x?.connect(); }],
  ["headers", { v4: ["8.8.8.8"] }, (x) => { x?.secure(); }], ["body", { v4: ["8.8.8.8"] }, (x) => { x?.respond(200); x?.data(enc.encode("{")); }],
];

test("row 58: the time limit covers lookup, connect, handshake, headers and body, and ends the work itself", async () => {
  for (const [stage, answers, reach] of STAGES) {
    const r = rig(answers);
    let settled = false;
    const result = r.transport.send(request({ timeoutMs: 1234 }), new AbortController().signal);
    void result.then(() => { settled = true; });
    await tick();
    reach(r.calls[0]);
    assert.deepEqual(r.clock.set_, [1234], stage);
    r.clock.advance(1233);
    await tick();
    assert.equal(settled, false, stage);
    r.clock.advance(1);
    isIdle(r);
    assert.deepEqual(await result, failed("timeout"), stage);
    assert.equal(r.calls.length, stage === "lookup" ? 0 : 1);
  }
});

// Time that passes while the host is busy: the clock moves on, and the timer that is due has not run yet.
test("row 58: elapsed time decides, not the timer: whatever is handled at or after the limit is a timeout", async () => {
  type Step = (x: NonNullable<Call>) => void;
  const begun: Step = (x) => { x.respond(200, JSON_HEADERS); x.data(enc.encode("{}")); };
  const steps: [string, Step, Step, string][] = [
    ["end", begun, (x) => { x.end(); }, "response"], ["data", (x) => { x.respond(200); }, (x) => { x.data(enc.encode("{}")); x.end(); }, "response"],
    ["headers", (x) => { x.secure(); }, (x) => { x.respond(200); x.end(); }, "response"], ["status", () => {}, (x) => { x.respond(404); }, "response"],
    ["empty body", (x) => { x.respond(200); }, (x) => { x.end(); }, "response"],
    ["too large", begun, (x) => { x.data(new Uint8Array(C.EXPLORER_MAX_RESPONSE_BYTES)); }, "too_large"], ["cut", begun, (x) => { x.abort("close"); }, "connection_failed"],
    ["stream error", begun, (x) => { x.abort("error"); }, "connection_failed"], ["closed", () => {}, (x) => { x.close(); }, "connection_failed"],
    ["TLS", (x) => { x.connect(); }, (x) => { x.error("CERT_HAS_EXPIRED"); }, "tls_failed"], ["refused reply", (x) => { x.secure(); }, (x) => { x.error("HPE_INVALID_CONSTANT"); }, "explorer_reply_refused"],
    ["stale", (x) => { x.secure(); }, (x) => { x.respond(200, { Age: "30" }); }, "explorer_reply_refused"],
  ];
  for (const [name, before, after, inTime] of steps) {
    for (const [t, expected] of [[2999, inTime], [2999.9, inTime], [3000, "timeout"], [4000, "timeout"], [Number.NaN, "timeout"]] as const) {
      const r = rig();
      r.clock.t = 500;
      const { x, result } = await open(r);
      before(x);
      r.clock.t = 500 + t;
      after(x);
      isIdle(r);
      assert.equal(await result.then((o) => (o.kind === "failure" ? o.failure : o.kind), (e: Error) => e.message), expected, `${name} at ${t}`);
      assert.equal(x.destroyed(), true);
    }
  }
});

test("row 58: no lookup and no connection starts once the time is over, and a further address is not tried", async () => {
  for (const [t, connects] of [[2999, 1], [3000, 0], [3001, 0], [Number.NaN, 0]] as const) {
    const r = rig();
    const result = r.transport.send(request(), new AbortController().signal);
    r.clock.t = t;
    await tick();
    assert.equal(r.calls.length, connects, String(t));
    assert.equal(r.log.includes("connect"), connects === 1);
    r.calls[0]?.close();
    assert.deepEqual(await result, failed(connects === 1 ? "connection_failed" : "timeout"));
    isIdle(r);
  }
  // The preparation of the connection takes the rest of the time.
  const f = fakeNet();
  const clock = manualScheduler();
  const slow = createExplorerHttpTransport({ net: { ...f.net, rootCertificates: () => { clock.t = 3000; return []; } }, scheduler: clock, onRetryAfter: () => {} });
  const prepared = slow.send(request(), new AbortController().signal);
  await tick();
  assert.deepEqual([f.calls.length, f.live, clock.timers.size], [0, { lookups: 0, agents: 0, requests: 0 }, 0]);
  assert.deepEqual(await prepared, failed("timeout"));
  // A clock that throws leaves no time either.
  const g = fakeNet();
  const broken = createExplorerHttpTransport({ net: g.net, scheduler: { ...manualScheduler(), now: () => { throw new Error("SECRET"); } }, onRetryAfter: () => {} });
  const unread = broken.send(request(), new AbortController().signal);
  await tick();
  assert.deepEqual(g.log, []);
  assert.deepEqual(await unread, failed("timeout"));

  // Each step of a connection that has been made. It has no successor, in time or not.
  for (const event of ["connect", "secureConnect"] as const) {
    for (const [t, stopped] of [[2999, false], [3000, true]] as const) {
      const r = rig({ v4: ["8.8.8.8", "1.1.1.1"] });
      const { x, result } = await open(r);
      x.opened();
      await tick();
      r.clock.t = t;
      x.on(event);
      assert.equal(x.destroyed(), stopped, `${event} at ${t}`);
      x.close();
      assert.deepEqual(await result, failed(stopped ? "timeout" : "connection_failed"));
      assert.equal(r.calls.length, 1);
      isIdle(r);
    }
  }
});

// Ways in which one address is given up. The clock moves on alone: the timer of the whole read has not run.
const runLast = (r: Rig): void => { const [id, x] = [...r.clock.timers].at(-1) ?? assert.fail("no timer"); r.clock.timers.delete(id); x.fn(); };
const GIVEN_UP: readonly [string, (r: Rig, x: NonNullable<Call>) => void][] = [
  ["fails at once", (_r, x) => { x.error("ENETUNREACH"); x.opened(); x.close(); }], ["fails later", (_r, x) => { x.opened(); x.error("ECONNREFUSED"); x.close(); }],
  ["closes", (_r, x) => { x.opened(); x.close(); }], ["takes too long", (r) => { runLast(r); }],
];

test("row 58: every further address passes the time check first, however the one before it was given up", async () => {
  for (const [name, giveUp] of GIVEN_UP) {
    for (const [t, more] of [[2999, true], [2999.9, true], [3000, false], [3000.1, false], [3001, false], [10_000, false], [Number.NaN, false]] as const) {
      const label = `${name} at ${t}`;
      const r = rig({ v4: ["8.8.8.8", "1.1.1.1"] });
      r.clock.t = 500;
      const ctl = new AbortController();
      const { x, result } = await open(r, request(), ctl.signal);
      assert.deepEqual(r.clock.set_, [3000, 1000]);
      r.clock.t = 500 + t;
      giveUp(r, x);
      assert.equal(x.destroyed(), true, label);
      assert.equal(r.calls.length, more ? 2 : 1, label);
      if (more) {
        assert.deepEqual(r.live, { lookups: 1, agents: 1, requests: 1 }, label);
        // The last address has no limit of its own, and the limit of the read is the first one still.
        assert.deepEqual([r.clock.set_, r.clock.timers.size], [[3000, 1000], 1], label);
        // The time runs out before the second address is handed over: nothing connects.
        const second = r.calls[1] as NonNullable<Call>;
        let given = 0;
        second.options.lookup("explorer.veraanchor.com", {}, () => { given++; });
        r.clock.t = 3500;
        await tick();
        assert.equal(given, 0, label);
      }
      assert.deepEqual(await result, failed("timeout"), label);
      // Nothing is started or accepted afterwards.
      for (const late of [...r.calls]) { late.respond(200, JSON_HEADERS); late.data(enc.encode("{}")); late.end(); late.error("ECONNRESET"); late.close(); }
      await tick();
      assert.equal(r.calls.length, more ? 2 : 1, label);
      assert.equal(getEventListeners(ctl.signal, "abort").length, 0);
      isIdle(r);
    }
    // In time, the second address is as good as the first, or the last to fail.
    for (const answers of [true, false]) {
      const r = rig({ v4: ["8.8.8.8"], v6: ["2606:4700::1"] });
      const { x, result } = await open(r);
      r.clock.t = 2999;
      giveUp(r, x);
      const second = r.calls[1] as NonNullable<Call>;
      // The first one no longer counts, whatever is still reported about it.
      x.close();
      x.error("CERT_HAS_EXPIRED");
      if (answers) { second.respond(200, JSON_HEADERS); second.data(enc.encode("{}")); second.end(); } else second.error("ECONNREFUSED");
      const o = await result;
      assert.equal(o.kind === "failure" ? o.failure : o.kind, answers ? "response" : "connection_failed", name);
      assert.equal(r.calls.length, 2);
      isIdle(r);
    }
  }
});

test("rows 7, 58: the addresses share one time limit, each is tried once, and the families take turns", async () => {
  const r = rig({ v4: ["8.8.8.8", "1.1.1.1", "8.8.8.8", "9.9.9.9"], v6: ["2606:4700::1", "2606:4700::1"] });
  const { result } = await open(r);
  const tried: unknown[] = [];
  for (const step of [0, 1000, 1000]) {
    r.clock.advance(step);
    assert.deepEqual(r.live, { lookups: 1, agents: 1, requests: 1 });
    r.calls.at(-1)?.options.lookup("explorer.veraanchor.com", {}, (_e, address) => { tried.push(address); });
    await tick();
  }
  assert.deepEqual(tried, ["8.8.8.8", "2606:4700::1", "1.1.1.1"]);
  // The third address has had its time as well, but so has the read.
  r.clock.advance(1000);
  assert.deepEqual(await result, failed("timeout"));
  assert.equal(r.calls.length, 3);
  assert.deepEqual(r.clock.set_, [3000, 1000, 1000, 1000]);
  isIdle(r);
  // Failures leave time for all of them, and none is tried twice.
  const all = rig({ v4: ["8.8.8.8", "1.1.1.1", "8.8.8.8", "9.9.9.9"], v6: ["2606:4700::1", "2606:4700::1"] });
  const through = await open(all);
  for (let i = 0; i < 4; i++) all.calls[i]?.error("ECONNREFUSED");
  assert.deepEqual(await through.result, failed("connection_failed"));
  assert.equal(all.calls.length, 4);
  isIdle(all);
});

test("a connection that is made ends the search for an address: its own limit is off, and a fault has no successor", async () => {
  const faults: [string, string][] = [["ECONNRESET", "connection_failed"], ["CERT_HAS_EXPIRED", "tls_failed"]];
  for (const [code, expected] of faults) {
    const r = rig({ v4: ["8.8.8.8", "1.1.1.1"] });
    const { x, result } = await open(r);
    x.connect();
    r.clock.advance(2000);
    assert.deepEqual([r.calls.length, x.destroyed()], [1, false]);
    x.error(code);
    assert.deepEqual(await result, failed(expected));
    assert.equal(r.calls.length, 1);
    isIdle(r);
  }
});

test("row 59: a cancellation between or during attempts wins, tries no other address and releases everything", async () => {
  for (const t of [0, 2999, 3000, 4000]) {
    for (const [name, giveUp] of GIVEN_UP) {
      for (const second of [false, true]) {
        const r = rig({ v4: ["8.8.8.8", "1.1.1.1", "9.9.9.9"] });
        const ctl = new AbortController();
        const { x, result } = await open(r, request(), ctl.signal);
        if (second) giveUp(r, x);
        const last = r.calls.at(-1) as NonNullable<Call>;
        let given = 0;
        last.options.lookup("explorer.veraanchor.com", {}, () => { given++; });
        r.clock.t = t;
        ctl.abort("call_ended");
        isIdle(r);
        last.error("ENETUNREACH");
        last.close();
        await tick();
        assert.deepEqual(await result, failed("cancelled"), `${name} at ${t}`);
        assert.deepEqual([r.calls.length, given, getEventListeners(ctl.signal, "abort").length], [second ? 2 : 1, 0, 0]);
        isIdle(r);
      }
    }
  }
  // Cancelled while the second request is being made: it is destroyed as well, and leaves no timer.
  const f = fakeNet({ v4: ["8.8.8.8", "1.1.1.1", "9.9.9.9"] });
  const clock = manualScheduler();
  const ctl = new AbortController();
  const t = createExplorerHttpTransport({
    net: { ...f.net, request: (options, onResponse) => { const made = f.net.request(options, onResponse); if (f.calls.length === 2) ctl.abort("call_ended"); return made; } },
    scheduler: clock, onRetryAfter: () => {},
  });
  const result = t.send(request(), ctl.signal);
  await tick();
  f.calls[0]?.error("ECONNREFUSED");
  assert.deepEqual(await result, failed("cancelled"));
  assert.deepEqual([f.calls.length, f.live, clock.timers.size], [2, { lookups: 0, agents: 0, requests: 0 }, 0]);
});

// Node asks for the addresses inside request(), before anybody can listen to the socket. An answer given there lets every
// connection fail there too, and that error then ends the process. Real sockets: transportNodeTls.test.ts.
test("the addresses are given after request() has returned, and not at all once the read is over", async () => {
  const cases: [string, (r: Rig, x: NonNullable<Call>, ctl: AbortController) => void, number, string][] = [
    ["in time", (r) => { r.clock.t = 2999; }, 1, "connection_failed"], ["at the limit", (r) => { r.clock.t = 3000; }, 0, "timeout"],
    ["no clock", (r) => { r.clock.t = Number.NaN; }, 0, "timeout"], ["cancelled", (_r, _x, ctl) => { ctl.abort("call_ended"); }, 0, "cancelled"],
    ["cancelled after the limit", (r, _x, ctl) => { r.clock.t = 4000; ctl.abort("call_ended"); }, 0, "cancelled"],
    ["already failed", (_r, x) => { x.error("ENETUNREACH"); }, 0, "connection_failed"],
  ];
  for (const [name, meanwhile, answers, expected] of cases) {
    const r = rig();
    const ctl = new AbortController();
    const { x, result } = await open(r, request(), ctl.signal);
    let given = 0;
    x.options.lookup("explorer.veraanchor.com", { all: true }, () => { given++; });
    assert.equal(given, 0, name);
    meanwhile(r, x, ctl);
    await tick();
    assert.equal(given, answers, name);
    if (answers > 0) x.error("ENETUNREACH");
    assert.deepEqual(await result, failed(expected), name);
    assert.equal(getEventListeners(ctl.signal, "abort").length, 0);
    isIdle(r);
  }
  // A host that fails while it takes the addresses: the fixed error, and nothing unhandled.
  const r = rig();
  const { x, result } = await open(r);
  x.options.lookup("explorer.veraanchor.com", { all: true }, () => { throw new Error("SECRET"); });
  await refused(result);
  isIdle(r);
});

test("row 58: a timer that is delivered early waits for what is left; a cancellation still wins over an undelivered timer", async () => {
  const r = rig();
  const { result } = await open(r);
  const wake = (): void => { for (const [id, x] of [...r.clock.timers]) { r.clock.timers.delete(id); x.fn(); } };
  r.clock.t = 1000.5;
  wake();
  assert.deepEqual([r.clock.set_, r.clock.timers.size, r.live.requests], [[3000, 2000], 1, 1]);
  r.clock.t = 3000;
  wake();
  assert.deepEqual(await result, failed("timeout"));
  isIdle(r);

  const c = rig();
  const ctl = new AbortController();
  const late = await open(c, request(), ctl.signal);
  c.clock.t = 4000;
  ctl.abort("call_ended");
  assert.deepEqual(await late.result, failed("cancelled"));
  isIdle(c);
});

test("row 59: a cancellation settles at once in every stage, releases everything, and touches no other request", async () => {
  for (const [stage, answers, reach] of STAGES) {
    const r = rig(answers);
    const ctl = new AbortController();
    const result = r.transport.send(request(), ctl.signal);
    await tick();
    reach(r.calls[0]);
    // The core's own reason is a string, not an AbortError.
    ctl.abort("call_ended");
    isIdle(r);
    assert.deepEqual(await result, failed("cancelled"), stage);
  }
  const early = rig();
  const ended = new AbortController();
  ended.abort("call_ended");
  assert.deepEqual(await early.transport.send(request(), ended.signal), failed("cancelled"));
  assert.deepEqual([early.log, early.clock.set_], [[], []]);

  const r = rig();
  const ctl = new AbortController();
  const a = await open(r, request(), ctl.signal);
  const b = await open(r, detail());
  ctl.abort("call_ended");
  assert.deepEqual(await a.result, failed("cancelled"));
  assert.deepEqual([a.x.destroyed(), b.x.destroyed(), r.live], [true, false, { lookups: 1, agents: 1, requests: 1 }]);
  b.x.respond(200);
  b.x.end();
  assert.equal((await b.result).kind, "response");
  isIdle(r);
});

test("whatever the host reports after the end is handled and changes nothing; a finished request ignores its signal", async () => {
  const r = rig();
  const ctl = new AbortController();
  const { x, result } = await open(r, request(), ctl.signal);
  assert.equal(getEventListeners(ctl.signal, "abort").length, 1);
  x.respond(200);
  x.data(enc.encode("{}"));
  x.end();
  assert.equal(getEventListeners(ctl.signal, "abort").length, 0);
  const o = await result;
  ctl.abort();
  // An `error` without a listener would be thrown by a real emitter and end the process.
  assert.ok(x.error("ECONNRESET") > 0 && x.abort("error") > 0);
  x.close();
  x.data("not bytes");
  assert.equal(await result, o);
  isIdle(r);
});

test("a host that throws or sends something else: one fixed error without its text, and nothing is left behind", async () => {
  for (const part of ["resolver", "agent", "request", "rootCertificates"] as const) {
    const f = fakeNet();
    const clock = manualScheduler();
    const net = { ...f.net, [part]: () => { throw new Error("SECRET /home/x"); } };
    const t = createExplorerHttpTransport({ net, scheduler: clock, onRetryAfter: () => {} });
    await refused(t.send(request(), new AbortController().signal));
    assert.deepEqual([f.live, clock.timers.size], [{ lookups: 0, agents: 0, requests: 0 }, 0], part);
  }
  const r = rig();
  const { x, result } = await open(r);
  x.respond(200);
  x.data("text");
  await refused(result);
  isIdle(r);
});

// ---- The production composition over this transport, with simulated qualification ----

const ROW = {
  hedera_network: "testnet", dataset_key: "demo", dataset_id: "aaaaaaaa-1111-4222-8333-444444444444", dataset_version_id: V, visibility: "public",
  display_name: "Demo", active_version: 1, is_disabled: false, deleted_at: null, owner_user_id: "LEAK_OWNER", matrix_path: "/LEAK/PATH",
};
const PAGE = { network: "testnet", items: [ROW], count: 1, nextCursor: null };
const RESOLVED = {
  hedera_network: "testnet", dataset_key: "demo", dataset_id: ROW.dataset_id, dataset_version_id: V, visibility: "public", display_name: null, version: 1,
  dataset_fingerprint: "a".repeat(128), manifest_hash: null, is_disabled: false, publication_version_visibility: "public",
  publication_version_topic_id: "0.0.123", publication_version_sequence_number: "7", publication_version_message_id: "7@0.0.123",
  publication_version_transaction_id: null, publication_dataset_visibility: "public", publication_dataset_topic_id: "0.0.124",
  publication_dataset_sequence_number: "8", publication_dataset_message_id: "8@0.0.124", publication_dataset_transaction_id: null,
  owner_user_id: "LEAK_OWNER", matrix_path: "/LEAK/PATH",
};
const flags = (testnet: boolean, mainnet = false): QualificationFlags => ({ testnet: { search: testnet, resolve: testnet }, mainnet: { search: mainnet, resolve: mainnet } });
const query = { type: "dataset", network: "testnet", q: "demo" };
const ref = { type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V };
const [SEARCH, RESOLVE] = ["vera.search_public_evidence", "vera.resolve_public_evidence"];

function composed(on: QualificationFlags) {
  const f = fakeNet();
  const clock = manualScheduler();
  const made = composeCore({ net: f.net, scheduler: clock, utcNow: () => "2026-12-21T00:00:00.000Z" }, on);
  assert.ok(made.ok);
  const { core } = made;
  return {
    ...f, clock, core,
    async read(tool: string, args: object, answer: (x: NonNullable<Call>) => void) {
      const before = f.calls.length;
      const result = core.call(tool, args);
      await tick();
      const x = f.calls[before];
      if (x !== undefined) answer(x);
      const r = await result;
      assert.ok(r.kind === "result");
      return r.result;
    },
  };
}
const reply = (value: unknown, headers: Record<string, string> = JSON_HEADERS) => (x: NonNullable<Call>): void => { x.respond(200, headers); x.data(Buffer.from(JSON.stringify(value))); x.end(); };

test("search and resolve through client, core and transport: approved fields only, no owner identifier or internal path", async () => {
  const c = composed(flags(true));
  const s = await c.read(SEARCH, query, reply(PAGE));
  assert.equal(s.structuredContent.outcome.kind, "search_results");
  const p = await c.read(RESOLVE, ref, reply(RESOLVED));
  assert.equal(p.structuredContent.outcome.kind, "publication_resolution");
  assert.equal(/LEAK|owner_user_id|matrix_path/.test(JSON.stringify([s, p])), false);
  // D3: without is_disabled nothing is inferred, and nothing else is tried in its place.
  const { is_disabled: _absent, ...without } = RESOLVED;
  const before = c.calls.length;
  const u = await c.read(RESOLVE, ref, reply(without));
  assert.deepEqual(u.structuredContent.outcome, { kind: "source", source: "explorer", layer: "client_gate", status: "unavailable", reasonCode: "enabled_state_unavailable" });
  assert.equal(c.calls.length, before + 1);
  assert.ok(c.idle() && c.clock.timers.size === 0);
});

test("the client's gates hold over this transport: media type, JSON, duplicate keys, numbers and the network header", async () => {
  const text = JSON.stringify(PAGE);
  const raw = (body: string | Uint8Array, headers: Record<string, string> = JSON_HEADERS) => (x: NonNullable<Call>): void => { x.respond(200, headers); x.data(typeof body === "string" ? enc.encode(body) : body); x.end(); };
  const c = composed(flags(true));
  const run = async (answer: (x: NonNullable<Call>) => void) => {
    const o = (await c.read(SEARCH, query, answer)).structuredContent.outcome;
    return o.kind === "transport" ? o.failure : o.reasonCode ?? o.kind;
  };
  assert.equal(await run(raw(text)), "search_results");
  assert.equal(await run(raw(text, { ...JSON_HEADERS, "content-type": "text/html" })), "media_type_invalid");
  assert.equal(await run(raw(text.slice(0, -1))), "json_invalid");
  assert.equal(await run(raw(text.replace('"count":1', '"count":1,"count":1'))), "json_invalid");
  assert.equal(await run(raw(new Uint8Array([0x7b, 0xff, 0x7d]))), "encoding_invalid");
  assert.equal(await run(raw(text, { "content-type": "application/json" })), "network_unconfirmed");
  assert.equal(await run(raw(text, { ...JSON_HEADERS, "x-hedera-network": "mainnet" })), "network_header_mismatch");
  assert.equal(await run(raw(text, { ...JSON_HEADERS, "Content-Encoding": "gzip" })), "transport_failed");
});

test("D2: a 429 pauses every read for 60 s, or for a longer Retry-After, on both networks", async () => {
  for (const [header, seconds] of [[null, 60], ["5", 60], ["60", 60], ["120", 120], ["soon", 60]] as const) {
    const c = composed(flags(true, true));
    const limited = await c.read(SEARCH, query, (x) => { x.respond(429, header === null ? {} : { "Retry-After": header }); });
    assert.deepEqual(limited.structuredContent.outcome, { kind: "transport", failure: "rate_limited", retryable: true });
    c.clock.advance(seconds * 1000 - 1);
    for (const network of ["testnet", "mainnet"]) {
      const paused = await c.read(SEARCH, { ...query, network }, () => { assert.fail("a read during the pause"); });
      assert.deepEqual(paused.structuredContent.outcome, { kind: "server", status: "rate_limited", retryable: true });
    }
    c.clock.advance(1);
    assert.equal((await c.read(SEARCH, query, reply(PAGE))).structuredContent.outcome.kind, "search_results", String(header));
    assert.equal(c.calls.length, 2);
  }
});

test("D2: no amount of response headers, no padding and no lateness avoids the pause after a 429", async () => {
  const pad = (count: number): [string, string][] => Array.from({ length: count }, (): [string, string] => ["X", "a"]);
  const cases: [string, (c: ReturnType<typeof composed>, x: NonNullable<Call>) => void, number, string][] = [
    ["128 headers", (_c, x) => { x.respond(429, pad(128)); }, 60, "rate_limited"], ["129 headers", (_c, x) => { x.respond(429, pad(129)); }, 60, "response_malformed"],
    ["2000 headers", (_c, x) => { x.respond(429, pad(2000)); }, 60, "response_malformed"],
    ["129 headers, shorter", (_c, x) => { x.respond(429, [...pad(128), ["Retry-After", "5"]]); }, 60, "response_malformed"],
    ["128 headers, longer", (_c, x) => { x.respond(429, [...pad(127), ["Retry-After", "120"]]); }, 120, "rate_limited"],
    ["129 headers, longer", (_c, x) => { x.respond(429, [...pad(128), ["Retry-After", "120"]]); }, 120, "response_malformed"],
    ["a long value", (_c, x) => { x.respond(429, [["X", "a".repeat(9000)]]); }, 60, "response_malformed"],
    ["padded seconds", (_c, x) => { x.respond(429, { "Retry-After": "0000000000000120" }); }, 120, "rate_limited"],
    // The header block is over the byte limit, so the parser gives no status: it may have been a 429.
    ["no status", (_c, x) => { x.secure(); x.error("HPE_HEADER_OVERFLOW"); }, 60, "response_too_large"],
    ["late", (c, x) => { c.clock.t = 3000; x.respond(429, { "Retry-After": "120" }); }, 120, "timeout"],
    ["late, no status", (c, x) => { c.clock.t = 3000; x.secure(); x.error("HPE_HEADER_OVERFLOW"); }, 60, "timeout"],
  ];
  for (const [name, answer, seconds, failure] of cases) {
    for (const first of ["testnet", "mainnet"] as const) {
      const c = composed(flags(true, true));
      const o = (await c.read(SEARCH, { ...query, network: first }, (x) => { answer(c, x); })).structuredContent.outcome;
      assert.equal(o.failure, failure, name);
      for (const ms of [1, seconds * 1000 - 2]) {
        c.clock.advance(ms);
        for (const network of ["testnet", "mainnet"]) {
          const paused = await c.read(SEARCH, { ...query, network }, () => { assert.fail(`${name}: a read during the pause`); });
          assert.deepEqual(paused.structuredContent.outcome, { kind: "server", status: "rate_limited", retryable: true }, name);
        }
      }
      c.clock.advance(1);
      assert.equal((await c.read(SEARCH, query, reply(PAGE))).structuredContent.outcome.kind, "search_results", name);
      assert.equal(c.calls.length, 2);
      assert.ok(c.idle() && c.clock.timers.size === 0);
    }
  }
  // Neighbours: other statuses, and an overflow after the status was known, pause nothing.
  for (const answer of [
    (x: NonNullable<Call>) => { x.respond(503, pad(129)); }, (x: NonNullable<Call>) => { x.respond(200, JSON_HEADERS); x.error("HPE_HEADER_OVERFLOW"); },
  ]) {
    const c = composed(flags(true));
    await c.read(SEARCH, query, answer);
    assert.equal((await c.read(SEARCH, query, reply(PAGE))).structuredContent.outcome.kind, "search_results");
  }
});

test("through client and core: a page that arrives as the limit is reached is a timeout, not evidence", async () => {
  for (const [t, expected] of [[2999, "search_results"], [3000, "timeout"], [4000, "timeout"]] as const) {
    const c = composed(flags(true));
    const o = (await c.read(SEARCH, query, (x) => { c.clock.t = t; reply(PAGE)(x); })).structuredContent.outcome;
    assert.equal(o.failure ?? o.kind, expected, String(t));
    assert.ok(c.idle() && c.clock.timers.size === 0);
  }
});

test("cancelling a call reaches the socket and frees its permit; the call is not answered", async () => {
  const c = composed(flags(true));
  const ctl = new AbortController();
  const result = c.core.call(SEARCH, query, { signal: ctl.signal });
  await tick();
  c.calls[0]?.respond(200);
  ctl.abort();
  assert.ok(c.idle());
  assert.deepEqual(await result, { kind: "suppressed" });
  await tick();
  assert.deepEqual([c.core.admission.active(), c.clock.timers.size], [0, 0]);
});

test("an operation or network that is off reaches no lookup, connection or timer, for every qualification state", async () => {
  for (let i = 0; i < 16; i++) {
    const on: QualificationFlags = { testnet: { search: (i & 1) > 0, resolve: (i & 2) > 0 }, mainnet: { search: (i & 4) > 0, resolve: (i & 8) > 0 } };
    const c = composed(on);
    for (const network of ["testnet", "mainnet"] as const) {
      for (const [tool, args, enabled] of [[SEARCH, query, on[network].search], [RESOLVE, ref, on[network].resolve]] as const) {
        const [lines, timers] = [c.log.length, c.clock.set_.length];
        const o = await c.read(tool, { ...args, network }, (x) => { x.respond(503); });
        if (enabled) {
          assert.equal(o.structuredContent.outcome.failure, "http_unavailable");
          assert.ok(c.calls.at(-1)?.options.path.includes(`network=${network}`));
        } else {
          assert.equal(o.structuredContent.outcome.status, "denied");
          assert.deepEqual([c.log.length, c.clock.set_.length], [lines, timers]);
        }
      }
    }
  }
});
