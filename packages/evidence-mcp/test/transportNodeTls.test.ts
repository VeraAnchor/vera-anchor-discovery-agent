// The Explorer transport over Node's real TLS and HTTP, against a server on loopback. Lookups are answered locally and
// the connection is redirected to loopback (fixtures/tlsServer.ts), so nothing leaves the machine.
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { spawn } from "node:child_process";
import { getEventListeners } from "node:events";
import type { RequestListener } from "node:http";
import { Agent, request as httpsRequest } from "node:https";
import type { ServerOptions } from "node:https";
import { createServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { test } from "node:test";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";
import "./fixtures/source-client.ts";
import * as C from "../../evidence-client/src/index.ts";
import type { NodeHttp } from "../src/transportNode.ts";
import { listen, NO_ROUTE, OTHER_NAME, redirected, RIGHT_NAME } from "./fixtures/tlsServer.ts";
import type { LocalServer } from "./fixtures/tlsServer.ts";

const { createExplorerHttpTransport } = await import("../src/transportNode.ts");
const URL_ = C.searchUrl("testnet", "demo", 10);
const NODE: NodeHttp = {
  resolver: () => { throw new Error("not expected"); },
  agent: (options) => new Agent(options),
  request: (options, onResponse) => httpsRequest({ ...options, agent: options.agent as Agent }, onResponse),
  rootCertificates: () => rootCertificates,
};
const JSON_TYPE = { "content-type": "application/json" };
const ok: RequestListener = (_req, res) => { res.writeHead(200, JSON_TYPE).end('{"a":1}'); };

interface Options {
  readonly identity?: ServerOptions; readonly roots?: readonly string[] | null; readonly timeoutMs?: number; readonly max?: number
  // Added to the clock but not to the timers: time that has passed while no timer could run.
  readonly skew?: { ms: number }; readonly pauses?: number[]; readonly wrap?: (net: NodeHttp, port: number) => NodeHttp;
  // The clock itself, in place of the real one. The timers stay real.
  readonly clock?: { t: number };
  // The addresses that the next read really uses. Loopback when absent.
  readonly to?: () => readonly string[];
}
async function serving(respond: RequestListener, use: (send: (signal?: AbortSignal) => Promise<C.ExplorerHttpResponse>, server: LocalServer) => Promise<void>, o: Options = {}) {
  const server = await listen(o.identity ?? RIGHT_NAME, respond);
  const timers = new Set<unknown>();
  const scheduler = {
    now: () => o.clock?.t ?? performance.now() + (o.skew?.ms ?? 0),
    set: (fn: () => void, ms: number): unknown => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; },
    clear: (t: unknown): void => { timers.delete(t); clearTimeout(t as NodeJS.Timeout); },
  };
  const net = redirected(NODE, server.port, o.roots === undefined ? [RIGHT_NAME.cert, OTHER_NAME.cert] : o.roots, o.to);
  const transport = createExplorerHttpTransport({ net: o.wrap?.(net, server.port) ?? net, scheduler, onRetryAfter: (ms) => { o.pauses?.push(ms); } });
  try {
    await use((signal = new AbortController().signal) => transport.send({
      operation: "search", method: "GET", url: URL_, accept: "application/json", network: "testnet",
      maxResponseBytes: (o.max ?? C.EXPLORER_MAX_RESPONSE_BYTES) as typeof C.EXPLORER_MAX_RESPONSE_BYTES, timeoutMs: o.timeoutMs ?? 3000,
    }, signal), server);
    // Every connection closes without the server's doing, and no timer is left.
    await server.drained();
    assert.equal(timers.size, 0);
  } finally {
    await server.close();
  }
}
const kindOf = async (p: Promise<C.ExplorerHttpResponse>): Promise<string> => p.then((r) => (r.kind === "failure" ? r.failure : String(r.status)), (e: Error) => e.message);

test("a trusted peer with the right name: one GET with exactly the fixed headers, and the raw bytes back", async () => {
  await serving(ok, async (send, server) => {
    const r = await send();
    assert.ok(r.kind === "response");
    assert.deepEqual([r.status, r.finalUrl, r.redirected, new TextDecoder().decode(r.body)], [200, URL_, false, '{"a":1}']);
    assert.equal(Object.getPrototypeOf(r.body), Uint8Array.prototype);
    assert.deepEqual(server.requests, [{
      method: "GET", url: URL_.slice("https://explorer.veraanchor.com".length),
      // Connection: close is Node's own, because the agent keeps nothing alive.
      rawHeaders: ["Host", "explorer.veraanchor.com", "Accept", "application/json", "Accept-Encoding", "identity", "Cache-Control", "no-cache", "User-Agent", "vera-evidence-mcp", "Connection", "close"],
    }]);
    await send();
    assert.equal(server.connections(), 2, "a connection was reused");
  });
});

test("row 9: an unknown issuer, another name or an old TLS version is tls_failed, and no request is sent", async () => {
  const cases: [string, Options][] = [
    ["the bundled roots do not know the issuer", { roots: null }], ["no roots", { roots: [OTHER_NAME.cert] }],
    ["trusted issuer, other name", { identity: OTHER_NAME }],
    ["TLS 1.1 only", { identity: { ...RIGHT_NAME, minVersion: "TLSv1.1", maxVersion: "TLSv1.1", ciphers: "DEFAULT@SECLEVEL=0" } }],
  ];
  for (const [name, o] of cases) {
    await serving(ok, async (send, server) => {
      assert.equal(await kindOf(send()), "tls_failed", name);
      assert.equal(server.requests.length, 0, name);
      assert.ok(server.connections() > 0, name);
    }, o);
  }
});

test("row 10: a redirect to the same server is reported and not followed", async () => {
  await serving((_req, res) => { res.writeHead(302, { location: URL_ }).end("moved"); }, async (send, server) => {
    assert.equal(await kindOf(send()), "302");
    assert.equal(server.requests.length, 1);
  });
});

test("row 53: real streams are cut at the limit, chunked or declared, and pass exactly at it", async () => {
  const max = 200_000;
  const body = (size: number, declared: boolean): RequestListener => (_req, res) => {
    res.writeHead(200, { ...JSON_TYPE, ...(declared && { "content-length": String(size) }) });
    res.write(Buffer.alloc(size - 1, 32));
    res.end(" ");
  };
  for (const declared of [true, false]) {
    await serving(body(max, declared), async (send) => {
      const r = await send();
      assert.ok(r.kind === "response");
      assert.equal(r.body.byteLength, max);
    }, { max });
    await serving(body(max + 1, declared), async (send) => { assert.equal(await kindOf(send()), "too_large"); }, { max });
  }
  // An endless body.
  await serving((_req, res) => {
    res.writeHead(200, JSON_TYPE);
    const more = (): void => { while (!res.destroyed && res.write(Buffer.alloc(65536, 32))); if (!res.destroyed) res.once("drain", more); };
    more();
  }, async (send) => { assert.equal(await kindOf(send()), "too_large"); }, { max });
});

test("malformed HTTP, cut replies, oversized headers and content codings", async () => {
  const raw = (text: string): RequestListener => (req) => { req.socket.end(text); };
  const cases: [string, RequestListener, string][] = [
    ["not HTTP", raw("SECRET nonsense\r\n\r\n"), "explorer_reply_refused"],
    ["two lengths", raw("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 3\r\n\r\n{} "), "explorer_reply_refused"],
    ["length and chunks", raw("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n"), "explorer_reply_refused"],
    ["bad chunk", raw("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n"), "explorer_reply_refused"],
    ["cut body", raw("HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n{}"), "connection_failed"],
    ["cut chunks", raw("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n"), "connection_failed"],
    ["no reply", raw(""), "connection_failed"],
    ["upgrade", raw("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n"), "connection_failed"],
    ["header block over the limit", raw(`HTTP/1.1 200 OK\r\nX: ${"x".repeat(17000)}\r\nContent-Length: 2\r\n\r\n{}`), "too_large"],
    ["gzip", (_req, res) => { res.writeHead(200, { ...JSON_TYPE, "content-encoding": "gzip" }).end("x"); }, "explorer_reply_refused"],
    ["valid neighbour", raw("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"), "200"],
  ];
  await Promise.all(cases.map(([name, respond, expected]) => serving(respond, async (send) => { assert.equal(await kindOf(send()), expected, name); })));
});

test("rows 58, 59: the time limit and a cancellation close the socket while a body is pending", { timeout: 20000 }, async () => {
  const pending: RequestListener = (_req, res) => { res.writeHead(200, JSON_TYPE); res.write("{"); };
  await serving(pending, async (send) => { assert.equal(await kindOf(send()), "timeout"); }, { timeoutMs: 300 });
  await serving(() => {}, async (send) => { assert.equal(await kindOf(send()), "timeout"); }, { timeoutMs: 300 });
  const ctl = new AbortController();
  await serving((req, res) => { pending(req, res); setTimeout(() => { ctl.abort("call_ended"); }, 50); }, async (send) => { assert.equal(await kindOf(send(ctl.signal)), "cancelled"); });
});

test("row 58: a reply or a connection that comes after the limit is a timeout, even when no timer has run", async () => {
  for (const [late, expected] of [[0, "200"], [3000, "timeout"]] as const) {
    const skew = { ms: 0 };
    await serving((_req, res) => { res.writeHead(200, JSON_TYPE); res.write("{"); setTimeout(() => { skew.ms = late; res.end("}"); }, 50); }, async (send) => {
      assert.equal(await kindOf(send()), expected);
    }, { skew });
  }
  // The time runs out as the socket reports `event`, before the transport hears of it.
  const at = (event: string, act: (address: unknown) => void, request: NodeHttp["request"]): NodeHttp["request"] => (options, onResponse) => {
    const outgoing = request(options, onResponse);
    outgoing.on("socket", (s) => { (s as Socket).on(event, act); });
    return outgoing;
  };
  // A connection that is made too late carries no request.
  for (const [late, expected, requests] of [[0, "200", 1], [3000, "timeout", 0]] as const) {
    const skew = { ms: 0 };
    await serving(ok, async (send, server) => {
      assert.equal(await kindOf(send()), expected);
      assert.equal(server.requests.length, requests);
    }, { skew, wrap: (net) => ({ ...net, request: at("connect", () => { skew.ms = late; }, net.request) }) });
  }
});

test("row 58: Node starts no connection to a further address at or after the limit, however the first one fails", async () => {
  // Every TCP connection that this process starts, reported just before the connect call itself.
  const started: { readonly address: string }[] = [];
  let onStart = (): void => {};
  const hook = createHook({ init: (_id, type, _trigger, resource) => { if (type === "TCPCONNECTWRAP") { started.push(resource as { address: string }); onStart(); } } }).enable();
  try {
    // The kernel refuses the first pair inside connect(). Nothing listens on the second: the server is on 127.0.0.1.
    for (const pair of [NO_ROUTE, ["127.0.0.2", "127.0.0.3"], ["ff02::1", "ff02::2"], ["224.0.0.1", "ff02::1"], ["127.0.0.2", "224.0.0.1"], ["224.0.0.1", "127.0.0.1"]]) {
      for (const [at, inTime] of [[2999, true], [3000, false], [3000.5, false], [3050, false], [10_000, false]] as const) {
        const label = `${pair.join()} at ${at}`;
        const clock = { t: 0 };
        started.length = 0;
        // The first connection takes this long to start, and no timer runs meanwhile.
        onStart = () => { clock.t = at; };
        const { signal } = new AbortController();
        await serving(ok, async (send, server) => {
          const reaches = inTime && pair.includes("127.0.0.1");
          assert.equal(await kindOf(send(signal)), inTime ? (reaches ? "200" : "connection_failed") : "timeout", label);
          // Whatever Node had still planned would start now.
          for (let i = 0; i < 3; i++) await new Promise((resolve) => { setImmediate(resolve); });
          assert.deepEqual(started.map((s) => s.address), inTime ? pair : pair.slice(0, 1), label);
          assert.deepEqual([server.connections(), server.requests.length], reaches ? [1, 1] : [0, 0], label);
          assert.equal(getEventListeners(signal, "abort").length, 0);
        }, { clock, to: () => pair });
      }
    }
  } finally {
    hook.disable();
  }
});

test("a real 429 always reports its pause, and a real Age is judged by its bytes", async () => {
  const raw = (head: string): RequestListener => (req) => { req.socket.end(Buffer.from(`HTTP/1.1 ${head}\r\nContent-Length: 2\r\n\r\n{}`, "latin1")); };
  const more = (count: number): string => "\r\nX: a".repeat(count);
  const cases: [string, string, number[]][] = [
    [`429 Too Many Requests${more(127)}`, "429", [60_000]], [`429 Too Many Requests${more(128)}`, "429", [60_000]], [`429 Too Many Requests${more(1500)}`, "429", [60_000]],
    [`429 Too Many Requests${more(128)}\r\nRetry-After: 0000000000000120`, "429", [120_000]], [`429 Too Many Requests\r\nRetry-After: \u00a0120`, "429", [60_000]],
    [`429 Too Many Requests\r\nX: ${"x".repeat(17000)}`, "too_large", [60_000]], [`503 Unavailable${more(128)}`, "503", []],
    ["200 OK\r\nAge: 29", "200", []], ["200 OK\r\nAge: \t29 \t", "200", []], ["200 OK\r\nAge: 30", "explorer_reply_refused", []], ["200 OK\r\nAge: +29", "explorer_reply_refused", []],
    ["200 OK\r\nAge: \u00a029", "explorer_reply_refused", []], ["200 OK\r\nAge: 2\u00a0", "explorer_reply_refused", []], ["200 OK\r\nAge: 2\u00a0 ", "explorer_reply_refused", []],
  ];
  await Promise.all(cases.map(([head, expected, wanted]) => {
    const pauses: number[] = [];
    return serving(raw(head), async (send) => {
      assert.equal(await kindOf(send()), expected, head.slice(0, 60));
      assert.deepEqual(pauses, wanted, head.slice(0, 60));
    }, { pauses });
  }));
});

test("row 59: a cancellation at any moment of connecting is clean: no unhandled error, no open socket", async () => {
  // An unhandled socket error would fail this file.
  await serving(ok, async (send) => {
    await Promise.all(Array.from({ length: 60 }, async (_, i) => {
      const early = new AbortController();
      const result = send(early.signal);
      if (i < 20) for (let k = 0; k < i; k++) await Promise.resolve();
      else await new Promise((resolve) => { setTimeout(resolve, (i - 20) / 2); });
      early.abort("call_ended");
      assert.match(await kindOf(result), /^(cancelled|200)$/);
    }));
  });
});

test("no route to any address is connection_failed, releases everything, and leaves other reads alone", async () => {
  // An unhandled socket error would fail this file.
  const routes: (readonly string[])[] = [];
  const sockets: Socket[] = [];
  let agents = 0;
  const wrap = (net: NodeHttp): NodeHttp => ({
    ...net,
    agent: (options) => {
      const agent = net.agent(options);
      const destroy = agent.destroy.bind(agent);
      agents++;
      agent.destroy = () => { agents--; destroy(); };
      return agent;
    },
    request: (options, onResponse) => { const outgoing = net.request(options, onResponse); outgoing.on("socket", (s) => { sockets.push(s as Socket); }); return outgoing; },
  });
  await serving(ok, async (send, server) => {
    for (const lost of [NO_ROUTE.slice(0, 1), NO_ROUTE, [...NO_ROUTE, "ff02::1"], ["ff02::1"]]) {
      const { signal } = new AbortController();
      const connections = server.connections();
      routes.push(lost);
      sockets.length = 0;
      assert.deepEqual(await send(signal), { kind: "failure", failure: "connection_failed" }, lost.join());
      // The host reports the rest now.
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      assert.deepEqual([agents, getEventListeners(signal, "abort").length, server.connections()], [0, 0, connections], lost.join());
      // One socket for each address, and none of them is left.
      assert.deepEqual(sockets.map((s) => [s.destroyed, s.closed]), lost.map(() => [true, true]), lost.join());
      assert.equal(await kindOf(send()), "200", "the next read");
    }
    // A route to one of the addresses is enough.
    routes.push([...NO_ROUTE, "127.0.0.1"]);
    assert.equal(await kindOf(send()), "200");
    routes.push(NO_ROUTE, ["127.0.0.1"], NO_ROUTE, ["127.0.0.1"]);
    assert.deepEqual(await Promise.all([1, 2, 3, 4].map(() => kindOf(send()))), ["connection_failed", "200", "connection_failed", "200"]);
  }, { to: () => routes.shift() ?? ["127.0.0.1"], wrap });
});

test("rows 58, 59: without a route, the time limit and a cancellation still come first", async () => {
  for (const to of [NO_ROUTE, ["127.0.0.1"]]) {
    // The time runs out between request() and the answer to its lookup: nothing is connected.
    const skew = { ms: 0 };
    await serving(ok, async (send, server) => {
      assert.equal(await kindOf(send()), "timeout");
      assert.equal(server.connections(), 0);
    }, { to: () => to, skew, wrap: (net) => ({ ...net, request: (options, onResponse) => { const outgoing = net.request(options, onResponse); skew.ms = 3000; return outgoing; } }) });
  }
  // A cancellation at each step of the failure. Both outcomes occur, and no other.
  const seen = new Set<string>();
  await serving(ok, async (send) => {
    for (let i = 0; i < 40; i++) {
      const ctl = new AbortController();
      const result = send(ctl.signal);
      // First by promise reactions alone, which all come before Node reports the socket's error, then by its ticks.
      for (let k = 0; k < i % 20; k++) await (i < 20 ? Promise.resolve() : new Promise<void>((resolve) => { process.nextTick(resolve); }));
      ctl.abort("call_ended");
      seen.add(await kindOf(result));
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  }, { to: () => NO_ROUTE });
  assert.deepEqual([...seen].sort(), ["cancelled", "connection_failed"]);
});

// The whole executable over this transport: src/cli.ts unmodified, with its own network parts. SIM_MODE=wire swaps the
// composition for the production one with testnet qualified, redirected to the server here.
const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const search = (id: number, network = "testnet") => ({
  jsonrpc: "2.0", id, method: "tools/call",
  params: { name: "vera.search_public_evidence", arguments: { type: "dataset", network, q: "demo" }, _meta: META },
});
function executable(port: number, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", at("./fixtures/source-client.ts"), "--import", at("./fixtures/executable-child.ts"), at("../src/cli.ts")], {
    env: { ...env, SIM_MODE: "wire", SIM_PORT: String(port) }, shell: false, stdio: ["pipe", "pipe", "pipe"],
  });
  const timer = setTimeout(() => { child.kill("SIGKILL"); }, 20000);
  let out = "";
  let err = "";
  const waiters: (() => void)[] = [];
  child.stdout.setEncoding("utf8").on("data", (t: string) => { out += t; for (const w of waiters.splice(0)) w(); });
  child.stderr.setEncoding("utf8").on("data", (t: string) => { err += t; });
  const closed = new Promise<number | null>((resolve) => { child.on("close", (code) => { clearTimeout(timer); for (const w of waiters.splice(0)) w(); resolve(code); }); });
  return {
    child,
    write: (m: object): void => { child.stdin.write(`${JSON.stringify(m)}\n`); },
    async line(count = 1): Promise<string> { while (out.split("\n").length <= count && child.exitCode === null) await new Promise<void>((resolve) => { waiters.push(resolve); }); return out; },
    end: async () => ({ code: await closed, out, err }),
  };
}
const PAGE = JSON.stringify({
  network: "testnet", count: 1, nextCursor: null,
  items: [{
    hedera_network: "testnet", dataset_key: "demo", dataset_id: "aaaaaaaa-1111-4222-8333-444444444444", dataset_version_id: "1a111111-2222-4333-8444-55555555555f",
    visibility: "public", display_name: "Demo", active_version: 1, is_disabled: false, deleted_at: null, owner_user_id: "LEAK_OWNER", matrix_path: "/LEAK/PATH",
  }],
});

test("the executable reads over its own network parts; proxy settings are inert; nothing private is on stdout or stderr", async () => {
  // Any connection here means a proxy setting was obeyed.
  let trapped = 0;
  const trap = createServer((s) => { trapped++; s.destroy(); });
  await new Promise<void>((resolve) => { trap.listen(0, "127.0.0.1", resolve); });
  const proxy = `http://127.0.0.1:${(trap.address() as AddressInfo).port}`;
  const server = await listen(RIGHT_NAME, (_req, res) => { res.writeHead(200, { ...JSON_TYPE, "x-hedera-network": "testnet", "cache-control": "public, max-age=30" }).end(PAGE); });
  try {
    const c = executable(server.port, { NODE_OPTIONS: "--use-env-proxy", HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy });
    c.write(search(1));
    await c.line();
    c.child.stdin.end();
    const e = await c.end();
    assert.deepEqual([e.code, e.err, trapped, server.requests.length], [0, "", 0, 1]);
    const outcome = JSON.parse(e.out).result.structuredContent.outcome;
    assert.deepEqual([outcome.kind, outcome.candidates.length], ["search_results", 1]);
    assert.equal(/LEAK|owner_user_id|matrix_path/.test(e.out), false);
  } finally {
    await server.close();
    trap.close();
  }
});

test("the executable survives reads that find no route: each is answered once, without its cause, and the next one succeeds", async () => {
  const server = await listen(RIGHT_NAME, (_req, res) => { res.writeHead(200, { ...JSON_TYPE, "x-hedera-network": "testnet" }).end(PAGE); });
  try {
    const c = executable(server.port, { SIM_NO_ROUTE: "2" });
    for (const id of [1, 2, 3]) {
      c.write(search(id));
      await c.line(id);
    }
    c.child.stdin.end();
    const e = await c.end();
    assert.deepEqual([e.code, e.err, server.requests.length], [0, "", 1]);
    const replies = e.out.trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(replies.map((r) => r.id), [1, 2, 3]);
    const outcomes = replies.map((r) => r.result.structuredContent.outcome);
    for (const o of outcomes.slice(0, 2)) assert.deepEqual(o, { kind: "transport", failure: "connection_failed", retryable: true });
    assert.equal(outcomes[2].kind, "search_results");
    assert.equal(/ENETUNREACH|AggregateError|224\.0\.0|setServername/.test(e.out), false);
  } finally {
    await server.close();
  }
});

test("a signal during a read closes the socket and ends the executable with 0; a network that is off opens none", async () => {
  let reached = (): void => {};
  const reading = new Promise<void>((resolve) => { reached = resolve; });
  const server = await listen(RIGHT_NAME, (_req, res) => { res.writeHead(200, JSON_TYPE); res.write("{"); reached(); });
  try {
    const c = executable(server.port);
    c.write(search(1, "mainnet"));
    assert.equal(JSON.parse(await c.line()).result.structuredContent.outcome.reasonCode, "network_disabled");
    assert.equal(server.connections(), 0);
    c.write(search(2));
    await reading;
    c.child.kill("SIGTERM");
    await server.drained();
    const e = await c.end();
    assert.deepEqual([e.code, e.err, e.out.split("\n").length], [0, "", 2]);
  } finally {
    await server.close();
  }
});
