// The Mirror transport: which GETs a session allows, and what it hands to the verifier (05 rows 3-14, 53, 54, 56-59). Offline.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { Agent, request as httpsRequest } from "node:https";
import { test } from "node:test";
import { rootCertificates } from "node:tls";
import "./fixtures/source-client.ts";
import type { Network } from "../../evidence-client/src/index.ts";
import type { NodeHttp } from "../src/transportNode.ts";
import { tick } from "./fixtures/fakeNet.ts";
import type { Answers } from "./fixtures/fakeNet.ts";
import { CASES, chunk, drive, isIdle, JSON_TYPE, messagePath, mirrorRig, NETWORKS, reply, requestOf, row, sha3, T, txPath, txRow, windowPath } from "./fixtures/mirror.ts";
import type { Call, MirrorRig } from "./fixtures/mirror.ts";
import { listen, MIRROR_NAMES, OTHER_NAME, redirected, RIGHT_NAME } from "./fixtures/tlsServer.ts";

const { createMirrorTransport, MIRROR_HOSTS, MIRROR_LIMITS } = await import("../src/mirrorTransport.ts");
const { createMirrorObserver } = await import("../src/mirrorObserver.ts");

const GET: RequestInit = { method: "GET", headers: { Accept: "application/json" }, redirect: "error", credentials: "omit", cache: "no-store" };
const url = (n: Network, path: string): string => `https://${CASES[n].host}${path}`;

// The time of the observation that a session belongs to: from 0 on the rig's clock.
const WITHIN = { startedAt: 0, budgetMs: 10_000 };

function opened(n: Network = "testnet", o: { answers?: Answers; tx?: boolean; deps?: (r: MirrorRig) => object } = {}) {
  const r = mirrorRig(o.answers);
  const ctl = new AbortController();
  const session = createMirrorTransport({ ...r.deps, ...o.deps?.(r) })
    .open({ network: n, topicId: CASES[n].topic, sequenceNumber: CASES[n].seq, transactionId: o.tx === false ? null : CASES[n].tx }, ctl.signal, WITHIN);
  return { r, ctl, session, read: (path: string, init: RequestInit | undefined = GET) => session.read(url(n, path), init) };
}
async function past(s: ReturnType<typeof opened>, n: Network = "testnet"): Promise<void> {
  const first = await drive(s.r, s.read(messagePath(n)), (_p, x) => { reply(x, row(n)); });
  assert.equal(first.status, 200);
}
const refusedAs = async (s: ReturnType<typeof opened>, p: Promise<unknown>, fault: string, label = ""): Promise<void> => {
  await assert.rejects(p, { name: "Error", message: "mirror_read_refused" }, label);
  assert.equal(s.session.fault(), fault, label);
};

test("limits and hosts are the agreed ones, and fixed", () => {
  assert.deepEqual(MIRROR_LIMITS, { concurrentReads: 2, readTimeoutMs: 3000, responseBytes: 1048576, operationBytes: 2621440 });
  assert.deepEqual(MIRROR_HOSTS, { testnet: CASES.testnet.host, mainnet: CASES.mainnet.host });
  assert.ok(Object.isFrozen(MIRROR_LIMITS) && Object.isFrozen(MIRROR_HOSTS));
});

test("rows 3-6, 12: before the message is read, only its own URL passes; anything else ends the session before a lookup", async () => {
  for (const n of NETWORKS) {
    const other = n === "testnet" ? "mainnet" : "testnet";
    const good = url(n, messagePath(n));
    const origin = `https://${CASES[n].host}`;
    const bad: unknown[] = [
      url(other, messagePath(n)), good.replace("https:", "http:"), good.replace(origin, `${origin}:443`), good.replace(origin, `${origin}:8443`), good.replace(origin, `${origin}.`),
      good.replace("https://", "https://u:p@"), good.replace(origin, `${origin}.evil.example`), good.replace(origin, "https://127.0.0.1"), good.replace(origin, "https://explorer.veraanchor.com"),
      good.replace(origin, origin.toUpperCase()), `${good}?x=1`, `${good}#x`, `${good}/`, ` ${good}`, good.replace("/api/", "/api/../api/"), good.replace("/api/v1/", "/api/v1//"),
      good.replace("/topics/", "/%74opics/"), good.replace(CASES[n].topic, "0.0.1"), good.replace(String(CASES[n].seq), "1"), `${origin}/api/v1/topics/${CASES[n].topic}/messages`,
      `${origin}/api/v1/topics/${CASES[n].topic}`, `${origin}/api/v1/accounts/0.0.2`, `${origin}/api/v1/contracts/call`, url(n, txPath(n)),
      url(n, windowPath(n, "before", T)), url(n, windowPath(n, "after", T)), "", null, 1, new URL(good), new Request(good),
    ];
    for (const input of bad) {
      const s = opened(n);
      await refusedAs(s, s.session.read(input, GET), "egress_denied", String(input));
      assert.deepEqual([s.r.log, s.r.clock.set_, s.r.gate.asked], [[], [], 0], String(input));
      // And the right one no longer passes either.
      await assert.rejects(s.read(messagePath(n)), { message: "mirror_read_ended" });
      assert.deepEqual(s.r.log, []);
    }
  }
});

test("rows 5, 11: only the verifier's plain GET passes: no other method, header, body, redirect or credential mode", async () => {
  const bad: (RequestInit | undefined)[] = [
    undefined, {}, { ...GET, method: "POST" }, { ...GET, method: "get" }, { ...GET, method: "HEAD" }, { ...GET, body: "x" }, { ...GET, redirect: "follow" }, { ...GET, redirect: "manual" },
    { ...GET, credentials: "include" }, { ...GET, headers: { Accept: "application/json", Authorization: "Bearer SECRET" } }, { ...GET, headers: { Accept: "*/*" } }, { ...GET, headers: {} },
    { ...GET, headers: [["Accept", "application/json"], ["Cookie", "SECRET"]] },
  ];
  for (const init of bad) {
    const s = opened();
    await refusedAs(s, s.session.read(url("testnet", messagePath("testnet")), init), "egress_denied", JSON.stringify(init));
    assert.deepEqual(s.r.log, []);
  }
});

test("rows 8, 11: one fixed request to the network's own host, with checked address, bundled roots and nothing from the caller", async () => {
  for (const n of NETWORKS) {
    const s = opened(n);
    void s.read(messagePath(n)).catch(() => {});
    await tick();
    const { lookup: _lookup, agent: _agent, ...rest } = (s.r.calls[0] as Call).options;
    const host = CASES[n].host;
    assert.deepEqual(rest, {
      protocol: "https:", host, port: 443, method: "GET", path: messagePath(n),
      headers: { "Host": host, "Accept": "application/json", "Accept-Encoding": "identity", "Cache-Control": "no-cache", "User-Agent": "vera-evidence-mcp" },
      autoSelectFamily: false, servername: host, ca: ["BUNDLED-ROOT"], rejectUnauthorized: true, minVersion: "TLSv1.2", maxHeaderSize: 16384, insecureHTTPParser: false,
    });
    assert.deepEqual(s.r.log, ["resolver", `A ${host}`, `AAAA ${host}`, 'agent {"keepAlive":false,"maxCachedSessions":0}', "connect", "end"]);
    assert.deepEqual(s.r.clock.set_, [3000]);
    s.session.close();
    isIdle(s.r);
  }
});

test("row 12: the message opens two windows at its own timestamp and its own transaction, each once", async () => {
  const n = "testnet";
  const bad = [
    windowPath(n, "before", "1700000000.123456788"), windowPath(n, "before", "1700000000"), windowPath(n, "before", T).replace("limit=100", "limit=101"), windowPath(n, "before", T).replace("lte", "gte"),
    windowPath(n, "after", T).replace("asc", "desc"), windowPath(n, "after", T).replace("%3A", ":"), `${windowPath(n, "after", T)}&limit=1`, windowPath(n, "after", T).replace("&timestamp", "&encoding=utf-8&timestamp"),
    windowPath(n, "after", T).replace(CASES[n].topic, "0.0.1"), txPath("mainnet"), `${txPath(n)}?nonce=0`, CASES[n].tx, `/api/v1/transactions/${CASES[n].tx}`, messagePath(n),
  ];
  for (const path of bad) {
    const s = opened(n);
    await past(s);
    await refusedAs(s, s.read(path), "egress_denied", path);
    assert.equal(s.r.calls.length, 1, path);
  }
  // Each in a session of its own that has used all four. A later reply opens nothing, whatever timestamp it carries.
  const later = "1700000001.000000000";
  for (const again of [messagePath(n), windowPath(n, "after", T), windowPath(n, "before", T), txPath(n), windowPath(n, "after", later)]) {
    const s = opened(n);
    await past(s);
    for (const path of [windowPath(n, "after", T), windowPath(n, "before", T), txPath(n)]) {
      const before = s.r.calls.length;
      const result = s.read(path);
      await tick();
      assert.equal(s.r.calls[before]?.options.path, path);
      reply(s.r.calls[before] as Call, { messages: [], consensus_timestamp: later });
      assert.deepEqual(await (await result).json(), { messages: [], consensus_timestamp: later });
    }
    await refusedAs(s, s.read(again), "egress_denied", again);
    assert.equal(s.r.calls.length, 4);
    isIdle(s.r);
  }
  // Without a transaction in the scope there is none to look up, and an unusable timestamp opens no window.
  const without = opened(n, { tx: false });
  await past(without);
  await refusedAs(without, without.read(txPath(n)), "egress_denied");
  for (const at of ["x", 1, null, "1700000000.1&limit=1", "1.1234567890"]) {
    const u = opened(n);
    await drive(u.r, u.read(messagePath(n)), (_p, x) => { reply(x, row(n, { consensus_timestamp: at })); });
    await refusedAs(u, u.read(windowPath(n, "before", String(at))), "egress_denied");
  }
});

test("row 56: a third read at the same time is refused and stops the other two", async () => {
  const s = opened();
  await past(s);
  const live = [s.read(windowPath("testnet", "before", T)), s.read(windowPath("testnet", "after", T))];
  await tick();
  assert.equal(s.r.live.requests, 2);
  await refusedAs(s, s.read(txPath("testnet")), "egress_denied");
  isIdle(s.r);
  for (const p of live) await assert.rejects(p, { message: "mirror_read_failed" });
  assert.equal(s.r.calls.length, 3);
});

test("rows 7-8: a private, mixed or missing address is never connected to", async () => {
  for (const answers of [{ v4: ["10.0.0.1"] }, { v4: ["8.8.8.8", "127.0.0.1"] }, { v4: ["8.8.8.8"], v6: ["fe80::1"] }, { v4: ["169.254.169.254"] }, {}] as Answers[]) {
    const s = opened("testnet", { answers });
    await assert.rejects(s.read(messagePath("testnet")), { message: "mirror_read_failed" });
    assert.deepEqual([s.r.calls.length, s.session.fault()], [0, null]);
    isIdle(s.r);
  }
});

test("rows 10, 13, 20: the verifier gets a status without a body, or strict JSON in the right media type, and no header", async () => {
  const run = async (answer: (x: Call) => void) => {
    const s = opened();
    const res = await drive(s.r, s.read(messagePath("testnet")), (_p, x) => { answer(x); });
    isIdle(s.r);
    const text = res.body === null ? null : await res.text();
    // Whatever was not a usable reply ends the session.
    if (res.status !== 200 || text === "") await assert.rejects(s.read(windowPath("testnet", "after", T)), { message: "mirror_read_ended" });
    const others: string[] = [];
    res.headers.forEach((_v, k) => { if (k !== "content-type") others.push(k); });
    return [res.status, others, text];
  };
  for (const status of [204, 301, 302, 307, 400, 403, 404, 429, 500, 503]) {
    assert.deepEqual(await run((x) => { reply(x, null, status, { ...JSON_TYPE, Location: "https://evil.example/", "Set-Cookie": "SECRET", "Content-Length": "99999999" }); }), [status, [], null], String(status));
  }
  const good = JSON.stringify(row("testnet"));
  for (const type of ["application/json", "APPLICATION/JSON", "application/json; charset=utf-8", "application/json ;x"]) {
    assert.deepEqual(await run((x) => { reply(x, good, 200, { "content-type": type, "Set-Cookie": "SECRET" }); }), [200, [], good], type);
  }
  for (const type of ["text/html", "application/jsonx", "application/hal+json", "text/plain, application/json", ""]) assert.deepEqual(await run((x) => { reply(x, good, 200, { "content-type": type }); }), [200, [], ""], type);
  assert.deepEqual(await run((x) => { reply(x, good, 200, {}); }), [200, [], ""]);
  const bodies = [good.slice(0, -1), good.replace('"chunk_info":null', '"chunk_info":null,"chunk_info":null'), `\ufeff${good}`, "", "<html>", `${"[".repeat(65)}${"]".repeat(65)}`, new Uint8Array([0x7b, 0xff, 0x7d])];
  for (const body of bodies) assert.deepEqual(await run((x) => { reply(x, body); }), [200, [], ""], String(body).slice(0, 40));
});

test("row 53: one reply may have 1,048,576 bytes; one more, declared or not, is reported by its size alone", async () => {
  const max = MIRROR_LIMITS.responseBytes;
  const padded = (size: number): string => { const t = JSON.stringify(row("testnet")); return t + " ".repeat(size - t.length); };
  const run = async (answer: (x: Call) => void) => {
    const s = opened();
    const res = await drive(s.r, s.read(messagePath("testnet")), (_p, x) => { answer(x); });
    isIdle(s.r);
    assert.equal(s.session.fault(), null);
    return [res.status, res.headers.get("content-length"), res.body === null ? null : (await res.arrayBuffer()).byteLength];
  };
  assert.deepEqual(await run((x) => { reply(x, padded(max)); }), [200, null, max]);
  assert.deepEqual(await run((x) => { reply(x, padded(max + 1)); }), [200, String(max + 1), null]);
  assert.deepEqual(await run((x) => { x.respond(200, { ...JSON_TYPE, "Content-Length": String(max + 1) }); }), [200, String(max + 1), null]);
  assert.deepEqual(await run((x) => { x.respond(200, { ...JSON_TYPE, "Content-Length": "1" }); x.data(new Uint8Array(max + 1)); }), [200, String(max + 1), null]);
});

test("row 54: all replies of one session share 2,621,440 bytes; the byte after that stops every read", async () => {
  const MB = MIRROR_LIMITS.responseBytes;
  const left = MIRROR_LIMITS.operationBytes - 2 * MB;
  const reach = async (last: number) => {
    const s = opened();
    const first = JSON.stringify(row("testnet"));
    await drive(s.r, s.read(messagePath("testnet")), (_p, x) => { reply(x, first + " ".repeat(MB - first.length)); });
    const [a, b] = [s.read(windowPath("testnet", "before", T)), s.read(windowPath("testnet", "after", T))];
    a.catch(() => {});
    b.catch(() => {});
    await tick();
    const [, x, y] = s.r.calls as [Call, Call, Call];
    x.respond(200, JSON_TYPE);
    x.data(new Uint8Array(MB).fill(32));
    y.respond(200, JSON_TYPE);
    y.data(new Uint8Array(last).fill(32));
    return { s, a, b, x, y };
  };
  const at = await reach(left);
  assert.deepEqual([at.s.session.fault(), at.x.destroyed(), at.y.destroyed()], [null, false, false]);
  at.x.end();
  at.y.end();
  await Promise.all([at.a, at.b]);
  isIdle(at.s.r);
  const over = await reach(left + 1);
  assert.deepEqual([over.s.session.fault(), over.x.destroyed(), over.y.destroyed()], ["operation_limit", true, true]);
  isIdle(over.s.r);
  for (const p of [over.a, over.b]) await assert.rejects(p, { message: "mirror_read_failed" });
  await assert.rejects(over.s.read(txPath("testnet")), { message: "mirror_read_ended" });
  assert.equal(over.s.r.calls.length, 3);
});

test("rows 14, 57: a 429 starts the shared pause; while reads are held back none is sent, and a gate that fails holds back too", async () => {
  for (const [headers, ms] of [[{}, 60_000], [{ "Retry-After": "120" }, 120_000], [{ "Retry-After": "1" }, 60_000]] as const) {
    const s = opened();
    assert.equal((await drive(s.r, s.read(messagePath("testnet")), (_p, x) => { reply(x, null, 429, headers); })).status, 429);
    assert.deepEqual([s.r.pauses, s.session.fault()], [[ms], null]);
  }
  const held = opened();
  held.r.gate.open = false;
  await refusedAs(held, held.read(messagePath("testnet")), "rate_limited");
  assert.deepEqual(held.r.log, []);
  const later = opened();
  await past(later);
  later.r.gate.open = false;
  await refusedAs(later, later.read(windowPath("testnet", "after", T)), "rate_limited");
  assert.deepEqual([later.r.calls.length, later.r.gate.asked], [1, 2]);
  const r = mirrorRig();
  const broken = createMirrorTransport({ ...r.deps, mayRead: () => { throw new Error("SECRET"); } })
    .open({ network: "testnet", topicId: "0.0.1", sequenceNumber: 1, transactionId: null }, new AbortController().signal, WITHIN);
  await assert.rejects(broken.read("https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.1/messages/1", GET), { message: "mirror_read_refused" });
  assert.deepEqual([broken.fault(), r.log], ["rate_limited", []]);
});

test("rows 58-59: a read ends at 3,000 ms, and at once with the caller's signal or the session; nothing starts afterwards", async () => {
  const stages: [string, Answers | undefined, (x: Call | undefined) => void][] = [
    ["lookup", { stall: true }, () => {}], ["connect", undefined, () => {}], ["headers", undefined, (x) => { x?.secure(); }], ["body", undefined, (x) => { x?.respond(200, JSON_TYPE); x?.data(Buffer.from("{")); }],
  ];
  const ends: [string, (s: ReturnType<typeof opened>) => void][] = [
    ["time", (s) => { s.r.clock.advance(2999); assert.notEqual(s.r.clock.timers.size, 0); s.r.clock.advance(1); }], ["signal", (s) => { s.ctl.abort("call_ended"); }], ["close", (s) => { s.session.close(); s.session.close(); }],
  ];
  for (const [stage, answers, reach] of stages) {
    for (const [name, end] of ends) {
      const s = opened("testnet", answers === undefined ? {} : { answers });
      const result = s.read(messagePath("testnet"));
      result.catch(() => {});
      await tick();
      reach(s.r.calls[0]);
      end(s);
      isIdle(s.r);
      const calls = s.r.calls.length;
      await assert.rejects(result, { message: "mirror_read_failed" }, `${stage} ${name}`);
      await assert.rejects(s.read(messagePath("testnet")), { message: "mirror_read_ended" });
      await tick();
      assert.equal(s.r.calls.length, calls);
      assert.equal(s.session.fault(), null);
      s.session.close();
      assert.equal(getEventListeners(s.ctl.signal, "abort").length, 0);
    }
  }
  const r = mirrorRig();
  const early = createMirrorTransport(r.deps).open({ network: "testnet", topicId: "0.0.1", sequenceNumber: 1, transactionId: null }, AbortSignal.abort("call_ended"), WITHIN);
  await assert.rejects(early.read("https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.1/messages/1", GET), { message: "mirror_read_ended" });
  assert.deepEqual(r.log, []);
});

test("row 58: a read with time left itself starts nothing once the observation is over, although no timer has run", async () => {
  // Each place where the next piece of work starts. The process is held up right before it, until `at`.
  for (const [at, goes] of [[9999, true], [10_000, false], [10_001, false], [Number.NaN, false]] as const) {
    const label = String(at);
    const over = async (s: ReturnType<typeof opened>, result: Promise<unknown>, what: string): Promise<void> => {
      await refusedAs(s, result, "deadline_exceeded", `${what} ${label}`);
      isIdle(s.r);
      await assert.rejects(s.read(messagePath("testnet")), { message: "mirror_read_ended" });
    };
    const begin = async (s: ReturnType<typeof opened>): Promise<{ result: Promise<Response> }> => {
      s.r.clock.t = 9500;
      const result = s.read(messagePath("testnet"));
      result.catch(() => {});
      await tick();
      return { result };
    };

    const fresh = opened();
    fresh.r.clock.t = at;
    const first = fresh.read(messagePath("testnet"));
    first.catch(() => {});
    await tick();
    assert.deepEqual([fresh.r.calls.length, fresh.r.gate.asked, fresh.r.log.length > 0], goes ? [1, 1, true] : [0, 0, false], label);
    if (!goes) await over(fresh, first, "start");

    // The time runs out in the pause check, or while the timer is set: still no lookup.
    for (const deps of [
      (r: MirrorRig) => ({ mayRead: () => { r.clock.t = at; return true; } }),
      (r: MirrorRig) => ({ scheduler: { ...r.clock, now: r.clock.now, set: (fn: () => void, ms: number) => { r.clock.t = at; return r.clock.set(fn, ms); } } }),
    ]) {
      const s = opened("testnet", { deps });
      const { result } = await begin(s);
      assert.equal(s.r.log.includes("resolver"), goes, label);
      if (!goes) await over(s, result, "lookup");
    }

    let release = (): void => {};
    const named = opened("testnet", { deps: (r) => ({
      net: { ...r.net, resolver: () => ({ ...r.net.resolver(), resolve4: () => new Promise<string[]>((resolve) => { release = () => { resolve(["8.8.8.8"]); }; }) }) },
    }) });
    const { result: pending } = await begin(named);
    named.r.clock.t = at;
    release();
    await tick();
    assert.equal(named.r.calls.length, goes ? 1 : 0, label);
    if (!goes) await over(named, pending, "connection");

    // Node has the request, and connects as soon as it is given the address.
    const asked = opened();
    const { result: waiting } = await begin(asked);
    let given = 0;
    (asked.r.calls[0] as Call).options.lookup("x", {}, () => { given++; });
    asked.r.clock.t = at;
    await tick();
    assert.equal(given, goes ? 1 : 0, label);
    if (!goes) await over(asked, waiting, "address");

    const two = opened("testnet", { answers: { v4: ["8.8.8.8", "9.9.9.9"] } });
    const { result: failing } = await begin(two);
    two.r.clock.t = at;
    two.r.calls[0]?.error("ECONNREFUSED");
    assert.equal(two.r.calls.length, goes ? 2 : 1, label);
    if (!goes) await over(two, failing, "next address");

    const body = opened();
    const { result: reading } = await begin(body);
    body.r.clock.t = at;
    reply(body.r.calls[0] as Call, row("testnet"));
    if (goes) assert.equal((await reading).status, 200);
    else await over(body, reading, "body");
  }
  const broken = opened("testnet", { deps: (r) => ({ scheduler: { ...r.clock, now: () => { throw new Error("SECRET"); } } }) });
  await refusedAs(broken, broken.read(messagePath("testnet")), "deadline_exceeded");
  assert.deepEqual([broken.r.log, broken.r.gate.asked], [[], 0]);
});

test("row 58: each of the two lookups starts only with time left, whatever making the resolver or the lookup before it took", async () => {
  const host = CASES.testnet.host;
  // The process is held up while the resolver is made, or inside the first lookup, until `at`. No timer runs in this test.
  const held = (step: "resolver" | "A", start: number, at: number, o: { stall?: boolean; abort?: boolean } = {}) => {
    let abort = (): void => {};
    const during = (r: MirrorRig): void => { r.clock.t = at; if (o.abort === true) abort(); };
    const s = opened("testnet", { ...(o.stall === true ? { answers: { stall: true } } : {}), deps: (r) => ({ net: { ...r.net, resolver: () => {
      const d = r.net.resolver();
      if (step === "resolver") during(r);
      return { ...d, resolve4: (name: string) => { const a = d.resolve4(name); if (step === "A") during(r); return a; } };
    } } }) });
    abort = () => { s.ctl.abort("call_ended"); };
    s.r.clock.t = start;
    const result = s.read(messagePath("testnet"));
    result.catch(() => {});
    return { s, result, lookups: () => s.r.log.filter((l) => l.startsWith("A")) };
  };
  for (const step of ["resolver", "A"] as const) {
    const before = step === "A" ? [`A ${host}`] : [];
    for (const [at, goes] of [[9999, true], [10_000, false], [10_001, false], [Number.NaN, false]] as const) {
      const label = `${step} ${at}`;
      const { s, result, lookups } = held(step, 9500, at);
      // In the same turn: the lookups are refused where they would start, not when a callback finds the time over.
      assert.deepEqual(lookups(), goes ? [`A ${host}`, `AAAA ${host}`] : before, label);
      await tick();
      assert.equal(s.r.calls.length, goes ? 1 : 0, label);
      if (goes) {
        reply(s.r.calls[0] as Call, row("testnet"));
        assert.equal((await result).status, 200, label);
        s.session.close();
      } else {
        await refusedAs(s, result, "deadline_exceeded", label);
        await assert.rejects(s.read(messagePath("testnet")), { message: "mirror_read_ended" });
        assert.deepEqual(lookups(), before, label);
      }
      isIdle(s.r);
    }
    // The read's own 3,000 ms at the same two places, and a first lookup that is still pending is cancelled.
    for (const [at, goes] of [[2999, true], [3000, false]] as const) {
      const { s, result, lookups } = held(step, 0, at, { stall: true });
      assert.deepEqual([lookups(), s.r.live.lookups], goes ? [[`A ${host}`, `AAAA ${host}`], 1] : [before, 0], `${step} ${at}`);
      s.session.close();
      await assert.rejects(result, { message: "mirror_read_failed" });
      assert.equal(s.session.fault(), null);
      isIdle(s.r);
    }
    // The caller's signal during the same step, with time left: no further lookup either, and not as a deadline.
    const { s, result, lookups } = held(step, 9500, 9999, { abort: true });
    assert.deepEqual([lookups(), s.r.live.lookups], [before, 0]);
    await assert.rejects(result, { message: "mirror_read_failed" });
    assert.equal(s.session.fault(), null);
    isIdle(s.r);
  }
});

test("row 58: the timer of a read is set for whichever limit comes first, and says which one it was", async () => {
  for (const [start, ms, fault] of [[0, 3000, null], [6999, 3000, null], [7001, 2999, "deadline_exceeded"], [9999.5, 1, "deadline_exceeded"]] as const) {
    const s = opened();
    s.r.clock.t = start;
    const result = s.read(messagePath("testnet"));
    result.catch(() => {});
    await tick();
    assert.deepEqual([s.r.clock.set_, s.r.calls.length], [[ms], 1]);
    s.r.clock.advance(ms);
    isIdle(s.r);
    await assert.rejects(result, { message: fault === null ? "mirror_read_failed" : "mirror_read_refused" });
    assert.equal(s.session.fault(), fault);
  }
});

test("a host that throws gives a fixed error without its text", async () => {
  for (const part of ["resolver", "agent", "request", "rootCertificates"] as const) {
    const r: MirrorRig = mirrorRig();
    const session = createMirrorTransport({ ...r.deps, net: { ...r.net, [part]: () => { throw new Error("SECRET /home/x"); } } })
      .open({ network: "testnet", topicId: "0.0.1", sequenceNumber: 1, transactionId: null }, new AbortController().signal, WITHIN);
    await assert.rejects(session.read("https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.1/messages/1", GET), (e: Error) => e.message === "mirror_read_failed" && e.cause === undefined);
    isIdle(r);
  }
});

// Over Node's own TLS and HTTP, with every connection sent to a server on loopback (fixtures/tlsServer.ts).
const NODE: NodeHttp = {
  resolver: () => { throw new Error("not expected"); },
  agent: (options) => new Agent(options),
  request: (options, onResponse) => httpsRequest({ ...options, agent: options.agent as Agent }, onResponse),
  rootCertificates: () => rootCertificates,
};
const realTime = { now: () => performance.now(), set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clear: (t: unknown): void => { clearTimeout(t as NodeJS.Timeout); } };

test("row 9: a whole observation over real TLS on both networks; a peer with another name gets no request", async () => {
  for (const n of NETWORKS) {
    const parts = [chunk(1, 3, "one-"), chunk(2, 3, "two-"), chunk(3, 3, "three")].map((c): Record<string, unknown> => ({ ...c, topic_id: CASES[n].topic, sequence_number: (c.sequence_number as number) - CASES.testnet.seq + CASES[n].seq }));
    const at = String(parts[1]?.consensus_timestamp);
    const replies: Record<string, unknown> = {
      [messagePath(n)]: parts[1], [windowPath(n, "before", at)]: { messages: [parts[1], parts[0]] }, [windowPath(n, "after", at)]: { messages: parts.slice(1) }, [txPath(n)]: { transactions: [txRow(n)] },
    };
    for (const [identity, expected] of [[MIRROR_NAMES, "resolved"], [RIGHT_NAME, "unavailable"], [OTHER_NAME, "unavailable"]] as const) {
      const server = await listen(identity, (req, res) => { res.writeHead(200, JSON_TYPE).end(JSON.stringify(replies[req.url ?? ""])); });
      try {
        const observer = createMirrorObserver({ net: redirected(NODE, server.port, [identity.cert]), scheduler: realTime, onRetryAfter: () => {}, mayRead: () => true });
        const o = await observer.observe(requestOf(n, { transactionId: CASES[n].tx }), new AbortController().signal);
        assert.equal(o.status, expected);
        if (o.status === "resolved") {
          assert.deepEqual([o.observation.messageSha3_512, o.observation.messageBytes], [sha3("one-two-three"), 13]);
          assert.deepEqual(server.requests.map((q) => q.url).sort(), Object.keys(replies).sort());
          assert.ok(server.requests.every((q) => q.method === "GET" && q.rawHeaders[1] === CASES[n].host));
        } else {
          assert.equal(o.reasonCode, "MIRROR_TRANSPORT_UNAVAILABLE");
          assert.ok(server.connections() > 0 && server.requests.length === 0);
        }
        await server.drained();
      } finally {
        await server.close();
      }
    }
  }
});
