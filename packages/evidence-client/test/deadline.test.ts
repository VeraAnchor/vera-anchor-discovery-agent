// Client-owned hard deadline. Time comes from a hand-driven scheduler; nothing here sleeps or measures wall time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import * as api from "../src/index.ts";
import type { ExplorerDatasetClient, ExplorerHttpRequest } from "../src/index.ts";
import { raceDeadline } from "../src/deadline.ts";
import type { Settlement, SettlementCell } from "../src/deadline.ts";
import { createScheduledClient } from "../src/explorer.ts";
import { eligible, page, ref, respond, searchInput, T } from "./explorer-fixtures.ts";
import { isDeepFrozen } from "./fixtures.ts";

const EXCEEDED = { kind: "transport", failure: "deadline_exceeded", retryable: true };
const failed = (failure: string, retryable: boolean) => ({ kind: "transport", failure, retryable });
const listeners = (s: AbortSignal) => getEventListeners(s, "abort").length;
const turns = async (n = 50) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
// Two macrotask turns: any unhandled rejection has been reported by then.
const macroturns = async () => { for (let i = 0; i < 2; i++) await new Promise((r) => { setImmediate(r); }); };

function fakeScheduler() {
  let now = 0;
  let id = 0;
  const timers = new Map<number, { at: number; ms: number; fn: () => void }>();
  const s = {
    armed: [] as number[],
    pending: () => timers.size,
    now: () => now,
    set: (fn: () => void, ms: number): unknown => { timers.set(++id, { at: now + ms, ms, fn }); s.armed.push(ms); return id; },
    clear: (t: unknown) => { timers.delete(t as number); },
    // Time passes while the event loop is blocked: no callback runs.
    stall: (ms: number) => { now += ms; },
    advance: (ms: number) => {
      now += ms;
      for (const [k, t] of [...timers]) if (t.at <= now && timers.delete(k)) t.fn();
    },
    // The runtime delivers every pending timer now, due or not.
    wake: () => { for (const [k, t] of [...timers]) if (timers.delete(k)) t.fn(); },
  };
  return s;
}

type Send = (req: ExplorerHttpRequest, signal: AbortSignal) => unknown;

function setup(send: Send, over: Record<string, unknown> = {}) {
  const time = fakeScheduler();
  const h = { client: undefined as unknown as ExplorerDatasetClient, time, calls: [] as { request: ExplorerHttpRequest; signal: AbortSignal }[], clockCalls: 0 };
  const made = createScheduledClient({
    transport: { send: (request: ExplorerHttpRequest, signal: AbortSignal) => { h.calls.push({ request, signal }); return send(request, signal); } },
    clock: { now: () => { h.clockCalls++; return T; } },
    networks: { testnet: true },
    ...over,
  }, time);
  if (!made.ok) throw new Error("client");
  h.client = made.value;
  return h;
}

// A transport that ignores its signal and timeoutMs; the test settles it by hand, if ever.
function manual(over: Record<string, unknown> = {}) {
  const control: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
  const h = setup(() => new Promise((resolve, reject) => { control.push({ resolve, reject }); }), over);
  return { h, control };
}

const operations = [
  { name: "search", body: page(), ok: "search_results", run: (c: ExplorerDatasetClient, s?: AbortSignal) => c.search(searchInput(), s) },
  { name: "resolve", body: eligible(), ok: "resolution", run: (c: ExplorerDatasetClient, s?: AbortSignal) => c.resolve(ref(), s) },
  { name: "resolvePublication", body: eligible(), ok: "publication_resolution", run: (c: ExplorerDatasetClient, s?: AbortSignal) => c.resolvePublication(ref(), s) },
];

function track<X>(p: Promise<X>) {
  const t: { done: boolean; value: X | undefined } = { done: false, value: undefined };
  void p.then((v) => { t.done = true; t.value = v; });
  return t;
}

test("a transport that never settles is bounded: aborted, one send, no receipt, nothing left behind", async () => {
  for (const op of operations) {
    const { h } = manual();
    const caller = new AbortController();
    const r = track(op.run(h.client, caller.signal));
    await turns();
    assert.equal(h.time.pending(), 1);
    h.time.advance(9_999);
    await turns();
    assert.equal(r.done, false, `${op.name}: pending until the deadline`);
    assert.equal(h.calls[0]?.signal.aborted, false);

    h.time.advance(1);
    assert.equal(h.calls[0]?.signal.aborted, true, "aborted with the deadline, not later");
    await turns();
    assert.deepEqual(r.value, EXCEEDED, op.name);
    assert.ok(isDeepFrozen(r.value));
    assert.equal(h.calls.length, 1, "no retry");
    assert.equal(h.clockCalls, 0);
    assert.equal(h.time.pending(), 0);
    assert.equal(listeners(caller.signal), 0);
    assert.equal(listeners(h.calls[0]!.signal), 0);
  }
});

test("a fulfillment after the deadline is dropped unread", async () => {
  for (const op of operations) {
    const { h, control } = manual();
    const p = op.run(h.client);
    h.time.advance(10_000);
    const r = await p;
    const before = JSON.stringify(r);
    let read = 0;
    control[0]?.resolve(new Proxy(respond(h.calls[0]!.request, { body: op.body }), {
      getPrototypeOf: (t) => { read++; return Reflect.getPrototypeOf(t); },
      getOwnPropertyDescriptor: (t, k) => { read++; return Reflect.getOwnPropertyDescriptor(t, k); },
    }));
    await macroturns();
    assert.deepEqual(r, EXCEEDED, op.name);
    assert.equal(JSON.stringify(r), before);
    assert.equal(read, 0);
    assert.equal(h.clockCalls, 0);
    assert.equal(h.calls.length, 1);
    assert.equal(h.time.pending(), 0);
  }
});

test("a rejection after the deadline is consumed and changes nothing", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const op of operations) {
      const { h, control } = manual();
      const p = op.run(h.client);
      h.time.advance(10_000);
      const r = await p;
      control[0]?.reject(new Error("LEAK_LATE"));
      await macroturns();
      assert.deepEqual(r, EXCEEDED, op.name);
      assert.equal(h.time.pending(), 0);
    }
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("caller abort, then the transport settles before the deadline: cancelled, only once it settles", async () => {
  for (const op of operations) {
    const settle = [
      (c: { resolve: (v: unknown) => void }, q: ExplorerHttpRequest) => c.resolve(respond(q, { body: op.body })),
      (c: { reject: (e: unknown) => void }) => c.reject(new Error("LEAK_ABORT")),
      (c: { resolve: (v: unknown) => void }) => c.resolve({ kind: "failure", failure: "connection_failed" }),
    ];
    for (const act of settle) {
      const { h, control } = manual();
      const caller = new AbortController();
      const r = track(op.run(h.client, caller.signal));
      h.time.advance(1_000);
      caller.abort();
      assert.equal(h.calls[0]?.signal.aborted, true);
      h.time.advance(8_999);
      await turns();
      assert.equal(r.done, false, "cancelled is not reported while the read may be running");
      act(control[0] as never, h.calls[0]!.request);
      await turns();
      assert.deepEqual(r.value, { kind: "cancelled" }, op.name);
      assert.equal(h.clockCalls, 0);
      assert.equal(h.time.pending(), 0);
      assert.equal(listeners(caller.signal), 0);
      h.time.advance(60_000);
      await turns();
      assert.deepEqual(r.value, { kind: "cancelled" });
    }
  }
});

test("caller abort ignored by the transport until the deadline is deadline_exceeded, not cancelled", async () => {
  for (const op of operations) {
    for (const suppressed of [false, true]) {
      const { h, control } = manual();
      const caller = new AbortController();
      if (suppressed) caller.signal.addEventListener("abort", (e) => e.stopImmediatePropagation(), { once: true });
      const r = track(op.run(h.client, caller.signal));
      await turns();
      caller.abort(new Error("LEAK_REASON"));
      await turns();
      assert.equal(r.done, false);
      h.time.advance(10_000);
      await turns();
      assert.deepEqual(r.value, EXCEEDED, `${op.name} suppressed=${suppressed}`);
      assert.equal(h.time.pending() + listeners(caller.signal), 0);
      control[0]?.reject(new Error("LEAK_LATE"));
      await macroturns();
      assert.deepEqual(r.value, EXCEEDED);
    }
  }
});

test("once the deadline wins, a caller abort in any later microtask cannot turn it into cancelled", async () => {
  for (const op of operations) {
    const at = async (n: number) => {
      const { h } = manual();
      const caller = new AbortController();
      const r = track(op.run(h.client, caller.signal));
      await turns();
      h.time.advance(10_000);
      await turns(n);
      const settled = r.done;
      caller.abort();
      await turns();
      assert.deepEqual(r.value, EXCEEDED, `${op.name} turn ${n}`);
      return settled;
    };
    let n = 0;
    while (!(await at(n))) assert.ok(++n < 100);
    assert.ok(n >= 3, `several turns exist to abort in: ${n}`);
  }
});

test("success one millisecond before the deadline is published; the deadline then has no effect", async () => {
  for (const op of operations) {
    const { h, control } = manual();
    const r = track(op.run(h.client));
    h.time.advance(9_999);
    control[0]?.resolve(respond(h.calls[0]!.request, { body: op.body }));
    await turns();
    assert.equal(r.value?.kind, op.ok);
    assert.equal(h.time.pending(), 0);
    const before = JSON.stringify(r.value);
    h.time.advance(60_000);
    await turns();
    assert.equal(JSON.stringify(r.value), before);
    assert.equal(h.calls[0]?.signal.aborted, false, "a completed read is not aborted");
    assert.equal(h.clockCalls, 1);
  }
});

test("deadline first, success in the same turn: deadline_exceeded", async () => {
  for (const op of operations) {
    const { h, control } = manual();
    const p = op.run(h.client);
    h.time.advance(10_000);
    control[0]?.resolve(respond(h.calls[0]!.request, { body: op.body }));
    assert.deepEqual(await p, EXCEEDED, op.name);
    assert.equal(h.clockCalls, 0);
  }
});

test("elapsed time decides, not callback order: a settlement seen at or past the deadline is late while its timer is still queued", async () => {
  for (const op of operations) {
    for (const late of [10_000, 10_001, 50_000]) {
      for (const abort of [false, true]) {
        const { h, control } = manual();
        const caller = new AbortController();
        const p = op.run(h.client, caller.signal);
        h.time.stall(late);
        if (abort) caller.abort();
        control[0]?.resolve(respond(h.calls[0]!.request, { body: op.body }));
        assert.deepEqual(await p, EXCEEDED, `${op.name} ${late} abort=${abort}`);
        assert.equal(h.calls[0]?.signal.aborted, true);
        assert.equal(h.time.pending(), 0);
      }
    }
    const { h, control } = manual();
    const p = op.run(h.client);
    h.time.stall(9_999);
    control[0]?.resolve(respond(h.calls[0]!.request, { body: op.body }));
    assert.equal((await p).kind, op.ok);
  }
});

test("a transport that settles from its abort listener at the deadline does not win", async () => {
  for (const op of operations) {
    for (const how of ["resolve", "reject"] as const) {
      const h = setup((q, signal) => new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => (how === "resolve" ? resolve(respond(q, { body: op.body })) : reject(new Error("LEAK"))), { once: true });
      }));
      const p = op.run(h.client);
      h.time.advance(10_000);
      assert.deepEqual(await p, EXCEEDED, `${op.name} ${how}`);
      await macroturns();
    }
  }
});

test("a transport that blocks the event loop past the deadline is late even if it returns success or throws", async () => {
  for (const op of operations) {
    for (const thrown of [false, true]) {
      const h = setup((q) => {
        h.time.stall(10_000);
        if (thrown) throw new Error("LEAK_STACK");
        return respond(q, { body: op.body });
      });
      assert.deepEqual(await op.run(h.client), EXCEEDED, op.name);
      assert.equal(h.time.pending(), 0);
    }
  }
});

test("timeoutMs is the whole milliseconds left, at most 3000; nothing is sent when none are left", async () => {
  const cases: [number, number, number | null][] = [
    [100, 0, 100], [100, 0.4, 99], [2_999, 0, 2_999], [3_000, 0, 3_000], [3_001, 0, 3_000], [30_000, 0, 3_000],
    [10_000, 9_500, 500], [100, 99, 1], [100, 99.5, null], [100, 100, null], [100, 500, null],
  ];
  for (const op of operations) {
    for (const [deadlineMs, spent, expected] of cases) {
      const h = setup((q) => respond(q, { body: op.body }), { deadlineMs });
      const arm = h.time.set;
      h.time.set = (fn, ms) => { const t = arm(fn, ms); h.time.stall(spent); return t; };
      const r = await op.run(h.client);
      const label = `${op.name} ${deadlineMs} ${spent}`;
      if (expected === null) {
        assert.deepEqual(r, EXCEEDED, label);
        assert.equal(h.calls.length, 0, label);
      } else {
        assert.equal(r.kind, op.ok, label);
        assert.equal(h.calls[0]?.request.timeoutMs, expected, label);
      }
      assert.equal(h.time.pending(), 0);
    }
  }
});

test("every terminal path clears its timer and listeners; in-time failures keep their class", async () => {
  const cases: [string, Send, unknown][] = [
    ["timeout", () => ({ kind: "failure", failure: "timeout" }), failed("timeout", true)],
    ["connection", async () => ({ kind: "failure", failure: "connection_failed" }), failed("connection_failed", true)],
    ["cancelled", () => ({ kind: "failure", failure: "cancelled" }), { kind: "cancelled" }],
    ["spoofed deadline", () => ({ kind: "failure", failure: "deadline_exceeded" }), failed("response_malformed", false)],
    ["sync throw", () => { throw new Error("LEAK"); }, failed("transport_failed", false)],
    ["rejection", () => Promise.reject(new Error("LEAK")), failed("transport_failed", false)],
    ["hostile thenable", () => ({ get then() { throw new Error("LEAK"); } }), failed("transport_failed", false)],
    ["malformed", () => null, failed("response_malformed", false)],
    ["status", (q) => respond(q, { status: 504 }), failed("timeout", true)],
    ["bad json", (q) => respond(q, { body: "{\"a\":1,\"a\":2}" }), failed("json_invalid", false)],
  ];
  for (const op of operations) {
    for (const [name, send, expected] of cases) {
      const h = setup(send);
      const caller = new AbortController();
      assert.deepEqual(await op.run(h.client, caller.signal), expected, `${op.name} ${name}`);
      assert.deepEqual(h.time.armed, [10_000]);
      assert.equal(h.time.pending() + listeners(caller.signal) + listeners(h.calls[0]!.signal), 0, name);
    }
    // A receipt clock that throws rejects the operation, after the timer and listener are gone.
    const h = setup((q) => respond(q, { body: op.body }), { clock: { now: () => { throw new Error("LEAK"); } } });
    const caller = new AbortController();
    await assert.rejects(op.run(h.client, caller.signal), { message: "evidence-client: invalid clock" });
    assert.equal(h.time.pending() + listeners(caller.signal), 0);
  }
});

test("calls that send nothing arm no timer", async () => {
  const { h } = manual();
  const aborted = AbortSignal.abort();
  assert.deepEqual(await h.client.resolve(ref(), aborted), { kind: "cancelled" });
  assert.equal((await h.client.resolve(ref({ datasetKey: ".." }))).kind, "invalid_input");
  assert.equal((await h.client.search(searchInput(), "x" as never)).kind, "invalid_input");
  assert.equal((await h.client.resolvePublication(ref({ network: "mainnet" }))).kind, "client");
  assert.deepEqual(h.time.armed, []);
  assert.equal(h.calls.length, 0);
});

test("concurrent operations have independent deadlines", async () => {
  const { h, control } = manual({ deadlineMs: 1_000 });
  const caller = new AbortController();
  const first = track(h.client.resolve(ref(), caller.signal));
  h.time.advance(600);
  const second = track(h.client.search(searchInput(), caller.signal));
  h.time.advance(400);
  await turns();
  assert.deepEqual(first.value, EXCEEDED);
  assert.equal(second.done, false);
  assert.equal(h.calls[1]?.signal.aborted, false);
  assert.equal(h.time.pending(), 1);
  control[1]?.resolve(respond(h.calls[1]!.request, { body: page() }));
  await turns();
  assert.equal(second.value?.kind, "search_results");
  assert.equal(h.time.pending() + listeners(caller.signal), 0);
});

test("invalid deadlineMs fails construction with a stable error and no transport call or timer", () => {
  const cases: [unknown, string][] = [
    ["100", "wrong_type"], ["", "wrong_type"], [null, "wrong_type"], [undefined, "wrong_type"], [true, "wrong_type"],
    [1_000n, "wrong_type"], [[1_000], "wrong_type"], [{ valueOf: () => 1_000 }, "wrong_type"], [Object(1_000), "wrong_type"],
    [NaN, "value_invalid"], [Infinity, "value_invalid"], [-Infinity, "value_invalid"], [100.5, "value_invalid"],
    [29_999.999, "value_invalid"], [99, "value_invalid"], [99.999, "value_invalid"], [30_001, "value_invalid"], [30_000.001, "value_invalid"],
    [0, "value_invalid"], [-0, "value_invalid"], [-100, "value_invalid"], [Number.MAX_SAFE_INTEGER, "value_invalid"], [2 ** 31, "value_invalid"],
  ];
  let sends = 0;
  const options = (over: object) => ({ transport: { send: () => { sends++; } }, clock: { now: () => T }, networks: { testnet: true }, ...over });
  for (const [deadlineMs, code] of cases) {
    const time = fakeScheduler();
    const r = createScheduledClient(options({ deadlineMs }), time);
    assert.deepEqual(r, { ok: false, error: { code, field: "deadlineMs" } }, String(code));
    assert.deepEqual(api.createExplorerDatasetClient(options({ deadlineMs })), r, "stable, and the same through the public entry");
    assert.ok(isDeepFrozen(r));
    assert.deepEqual(time.armed, []);
  }
  for (const extra of [{ timeoutMs: 1_000 }, { deadline: 1_000 }, { scheduler: fakeScheduler() }]) {
    assert.deepEqual(api.createExplorerDatasetClient(options(extra)), { ok: false, error: { code: "unknown_field", field: null } });
  }
  const getter = Object.defineProperty(options({}), "deadlineMs", { get: () => 1_000, enumerable: true });
  assert.deepEqual(api.createExplorerDatasetClient(getter), { ok: false, error: { code: "input_unreadable", field: null } });
  assert.equal(sends, 0);
});

test("bounds are inclusive: 100 ms and 30,000 ms expire exactly there, and 10,000 ms is the default", async () => {
  assert.deepEqual(api.EXPLORER_DEADLINE_MS, { min: 100, max: 30_000, default: 10_000 });
  assert.ok(Object.isFrozen(api.EXPLORER_DEADLINE_MS));
  for (const op of operations) {
    for (const [over, ms] of [[{ deadlineMs: 100 }, 100], [{ deadlineMs: 30_000 }, 30_000], [{}, 10_000]] as const) {
      const { h } = manual(over);
      const r = track(op.run(h.client));
      assert.deepEqual(h.time.armed, [ms]);
      h.time.advance(ms - 1);
      await turns();
      assert.equal(r.done, false, `${op.name} ${ms}`);
      h.time.advance(1);
      await turns();
      assert.deepEqual(r.value, EXCEEDED);
    }
  }
});

test("the public client uses the system timer, clears it, and offers no scheduler hook", async () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { setTimeout: g.setTimeout, clearTimeout: g.clearTimeout, performance: g.performance };
  let now = 0;
  const armed: { fn: () => void; ms: number; token: object }[] = [];
  const cleared: unknown[] = [];
  g.setTimeout = (fn: () => void, ms: number) => { const token = {}; armed.push({ fn, ms, token }); return token; };
  g.clearTimeout = (t: unknown) => { cleared.push(t); };
  g.performance = { now: () => now };
  try {
    const intruder = fakeScheduler();
    const make = (over: object, send: Send) => {
      const r = (api.createExplorerDatasetClient as (...a: unknown[]) => ReturnType<typeof api.createExplorerDatasetClient>)(
        { transport: { send }, clock: { now: () => T }, networks: { testnet: true }, ...over }, intruder,
      );
      if (!r.ok) throw new Error("client");
      return r.value;
    };
    for (const [over, ms] of [[{ deadlineMs: 100 }, 100], [{ deadlineMs: 30_000 }, 30_000], [{}, 10_000]] as const) {
      armed.length = cleared.length = 0;
      const p = make(over, () => new Promise(() => {})).resolve(ref());
      assert.deepEqual(armed.map((a) => a.ms), [ms]);
      now += ms;
      armed[0]?.fn();
      assert.deepEqual(await p, EXCEEDED);
      assert.deepEqual(cleared, [armed[0]?.token]);
    }
    armed.length = cleared.length = 0;
    assert.equal((await make({ deadlineMs: 30_000 }, (q) => respond(q, { body: eligible() })).resolvePublication(ref())).kind, "publication_resolution");
    assert.equal(armed.length, 1);
    assert.deepEqual(cleared, [armed[0]?.token]);
    assert.deepEqual(intruder.armed, []);
    for (const name of ["createScheduledClient", "SYSTEM_SCHEDULER", "raceDeadline"]) assert.equal(name in api, false, name);
  } finally {
    Object.assign(g, saved);
  }
});

test("a timer delivered early is only a wake-up: an in-time cancellation or result still wins", async () => {
  for (const op of operations) {
    const run = () => {
      const { h, control } = manual({ deadlineMs: 100 });
      const caller = new AbortController();
      return { h, control, caller, r: track(op.run(h.client, caller.signal)) };
    };
    // Abort at 1, timer delivered at 99.25, transport cancelled at 99.5.
    const a = run();
    a.h.time.stall(1);
    a.caller.abort();
    a.h.time.stall(98.25);
    a.h.time.wake();
    await turns();
    assert.equal(a.r.done, false, `${op.name}: nothing is published before the deadline`);
    assert.deepEqual(a.h.time.armed, [100, 1], "armed again for what is left, rounded up");
    a.h.time.stall(0.25);
    a.control[0]?.resolve({ kind: "failure", failure: "cancelled" });
    await turns();
    assert.deepEqual(a.r.value, { kind: "cancelled" }, op.name);
    assert.equal(a.h.time.pending() + listeners(a.caller.signal), 0, "the second timer is cleared too");

    // The same early wake-up without an abort: the reply is published and the transport is never aborted.
    const b = run();
    b.h.time.stall(99.25);
    b.h.time.wake();
    b.control[0]?.resolve(respond(b.h.calls[0]!.request, { body: op.body }));
    await turns();
    assert.equal(b.r.value?.kind, op.ok);
    assert.equal(b.h.calls[0]?.signal.aborted, false);
    assert.equal(b.h.time.pending(), 0);
  }
});

test("repeated early wake-ups re-arm without a zero delay and expire once the deadline has elapsed", async () => {
  for (const op of operations) {
    for (const abort of [false, true]) {
      const { h } = manual({ deadlineMs: 100 });
      const caller = new AbortController();
      const r = track(op.run(h.client, caller.signal));
      if (abort) caller.abort();
      for (const step of [0, 40.5, 59, 0.4, 0.09]) {
        h.time.stall(step);
        h.time.wake();
        await turns();
        assert.equal(r.done, false, `${op.name} ${step}`);
        assert.equal(h.time.pending(), 1, "one timer at a time");
        assert.equal(h.calls[0]?.signal.aborted, abort);
      }
      assert.deepEqual(h.time.armed, [100, 100, 60, 1, 1, 1]);
      h.time.advance(1);
      await turns();
      assert.deepEqual(r.value, EXCEEDED);
      assert.equal(h.time.pending() + listeners(caller.signal), 0);
      assert.equal(h.time.armed.length, 6, "an expired timer is not armed again");
    }
    // Woken early, then exactly at the deadline: expired. A settlement in that same turn is late.
    const { h, control } = manual({ deadlineMs: 100 });
    const p = op.run(h.client);
    h.time.stall(99.5);
    h.time.wake();
    h.time.stall(0.5);
    h.time.wake();
    control[0]?.resolve(respond(h.calls[0]!.request, { body: op.body }));
    assert.deepEqual(await p, EXCEEDED, op.name);
    // Woken early, then settled at the deadline while the second timer is still queued: also late.
    const tie = manual({ deadlineMs: 100 });
    const q = op.run(tie.h.client);
    tie.h.time.stall(99.5);
    tie.h.time.wake();
    tie.h.time.stall(0.5);
    tie.control[0]?.resolve(respond(tie.h.calls[0]!.request, { body: op.body }));
    assert.deepEqual(await q, EXCEEDED, op.name);
    assert.equal(tie.h.time.pending(), 0);
  }
});

test("every terminal path empties the settlement cell, also while the send stays pending", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const time = fakeScheduler();
    const race = (start: () => unknown) => {
      const cell: SettlementCell = { live: null };
      const r = { cell, expired: 0, out: track<Settlement>(raceDeadline({ scheduler: time, ms: 100 }, start, () => { r.expired++; }, cell)) };
      return r;
    };
    // Three batches of 40 whose sends never settle in time.
    const control: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
    const all: ReturnType<typeof race>[] = [];
    for (let batch = 0; batch < 3; batch++) {
      const fresh = Array.from({ length: 40 }, () => race(() => new Promise((resolve, reject) => { control.push({ resolve, reject }); })));
      all.push(...fresh);
      assert.ok(fresh.every((r) => typeof r.cell.live === "function"), "attached while the race is open");
      time.advance(100);
      assert.ok(all.every((r) => r.cell.live === null), `batch ${batch}: emptied in the turn it expires`);
      await turns();
      assert.ok(all.every((r) => r.out.value?.kind === "expired"));
    }
    assert.equal(all.length, 120);
    assert.deepEqual(Reflect.ownKeys(all[0]!.cell), ["live"], "the cell holds nothing else");
    // Late settlements of both kinds reach an empty cell.
    control.forEach((c, i) => { if (i % 2) c.resolve("LATE"); else c.reject(new Error("LEAK_LATE")); });
    await macroturns();
    assert.ok(all.every((r) => r.cell.live === null && r.expired === 1 && r.out.value?.kind === "expired"));

    for (const [start, kind] of [
      [() => "x", "settled"], [async () => "x", "settled"], [() => Promise.reject(new Error("LEAK")), "rejected"],
      [() => { throw new Error("LEAK"); }, "rejected"], [() => { time.stall(100); return "x"; }, "expired"],
    ] as const) {
      const r = race(start);
      await turns();
      assert.equal(r.out.value?.kind, kind);
      assert.equal(r.cell.live, null, kind);
    }
    assert.equal(time.pending(), 0);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

// Supplements the test above: shows that nothing but the cell links a pending promise to its operation.
test("expired operations are collectable while the transport still holds its pending promises", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const live = async (refs: WeakRef<object>[]) => {
    for (let i = 0; i < 5; i++) { await macroturns(); gc(); }
    return refs.filter((r) => r.deref() !== undefined).length;
  };
  const kept = new AbortController();
  assert.equal(await live([new WeakRef(kept.signal)]), 1, "control: a held signal is seen as live");
  for (const shared of [true, false]) {
    const held: Promise<never>[] = [];
    const settle: ((e: unknown) => void)[] = [];
    const pending = () => { const p = new Promise<never>((_, reject) => { settle.push(reject); }); held.push(p); return p; };
    const one = shared ? pending() : undefined;
    const refs = { signal: [] as WeakRef<object>[], transport: [] as WeakRef<object>[], clock: [] as WeakRef<object>[] };
    const start = (i: number, time: ReturnType<typeof fakeScheduler>) => {
      const transport = { send: (_: unknown, signal: AbortSignal) => { refs.signal.push(new WeakRef(signal)); return one ?? pending(); } };
      const clock = { now: () => T };
      refs.transport.push(new WeakRef(transport));
      refs.clock.push(new WeakRef(clock));
      const made = createScheduledClient({ transport, clock, networks: { testnet: true }, deadlineMs: 100 }, time);
      if (!made.ok) throw new Error("client");
      return operations[i % 3]!.run(made.value, new AbortController().signal);
    };
    const batch = async () => {
      const time = fakeScheduler();
      const running = Array.from({ length: 40 }, (_, i) => start(i, time));
      time.advance(100);
      for (const r of await Promise.all(running)) assert.deepEqual(r, EXCEEDED);
    };
    for (let n = 1; n <= 3; n++) {
      await batch();
      assert.equal(refs.signal.length, 40 * n);
      for (const [name, list] of Object.entries(refs)) assert.equal(await live(list), 0, `${name} after batch ${n}, shared=${shared}`);
    }
    assert.equal(held.length, shared ? 1 : 120, "the promises are still held and pending");
    for (const reject of settle) reject(new Error("LEAK_LATE"));
    await macroturns();
  }
});

test("deadline_exceeded is the only added failure and qualifies no network", () => {
  assert.deepEqual(Object.keys(api.TRANSPORT_FAILURES), [
    "timeout", "rate_limited", "http_unavailable", "connection_failed", "transport_failed", "list_unavailable", "upstream_denied",
    "upstream_rejected", "unexpected_status", "redirect_denied", "final_url_mismatch", "response_too_large", "egress_denied",
    "response_malformed", "media_type_invalid", "encoding_invalid", "json_invalid", "deadline_exceeded",
  ]);
  const made = api.createExplorerDatasetClient({ transport: { send: () => null }, clock: { now: () => T }, deadlineMs: 100 });
  assert.ok(made.ok);
  for (const caps of [api.DEFAULT_CAPABILITIES, made.value.capabilities]) {
    assert.deepEqual(caps.networks, {
      testnet: { enabled: false, reasonCode: "not_qualified", operations: { search: { supported: false, reasonCode: "not_qualified" }, resolve: { supported: false, reasonCode: "not_qualified" } } },
      mainnet: { enabled: false, reasonCode: "not_qualified", operations: { search: { supported: false, reasonCode: "not_qualified" }, resolve: { supported: false, reasonCode: "not_qualified" } } },
    });
  }
});
