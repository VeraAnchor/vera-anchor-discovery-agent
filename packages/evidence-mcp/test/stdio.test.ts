// Lifecycle of the stdio transport: import, start, close, end of input, callback failures, cancellation under load,
// cleanup and bounded behavior over many cycles. Offline. The source is imported dynamically only, so that its first
// import in this file happens under the traps.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { isStrictJsonText } from "../../evidence-client/src/index.ts";
import type { InboundInfo, StdioTransport } from "../src/stdio.ts";

const load = (): Promise<typeof import("../src/stdio.ts")> => import("../src/stdio.ts");

function fakeScheduler() {
  let time = 0;
  let seq = 0;
  const timers = new Map<number, { fn: () => void; at: number }>();
  return {
    now: (): number => time,
    set(fn: () => void, ms: number): unknown { const id = ++seq; timers.set(id, { fn, at: time + ms }); return id; },
    clear(id: unknown): void { timers.delete(id as number); },
    advance(ms: number): void {
      const target = time + ms;
      for (;;) {
        let next: { id: number; at: number; fn: () => void } | undefined;
        for (const [id, t] of timers) if (t.at <= target && (next === undefined || t.at < next.at)) next = { id, ...t };
        if (next === undefined) break;
        timers.delete(next.id);
        time = Math.max(time, next.at);
        next.fn();
      }
      time = target;
    },
    size: (): number => timers.size,
  };
}

class FakeSource extends EventEmitter {
  paused = false;
  calls = 0;
  pause(): this { this.paused = true; this.calls++; return this; }
  resume(): this { this.paused = false; this.calls++; return this; }
  feed(data: string): void { this.emit("data", Buffer.from(data, "utf8")); }
}

class FakeSink extends EventEmitter {
  chunks: Uint8Array[] = [];
  mode: "sync" | "hold" = "sync";
  accept = true;
  held: ((error?: Error | null) => void)[] = [];
  write(chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
    this.chunks.push(chunk);
    if (this.mode === "sync") callback(null);
    else this.held.push(callback);
    return this.accept;
  }
  ids(): unknown[] {
    const text = Buffer.concat(this.chunks).toString("utf8");
    return text === "" ? [] : text.slice(0, -1).split("\n").map((l) => (JSON.parse(l) as { id: unknown }).id);
  }
  release(): boolean {
    const callback = this.held.shift();
    if (callback === undefined) return false;
    callback(null);
    this.emit("drain");
    return true;
  }
}

const tick = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const request = (id: unknown, method = "tools/call"): string => `${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`;
const cancel = (id: unknown): string => `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`;
const reply = (id: unknown): object => ({ jsonrpc: "2.0", id, result: {} });
const code = (promise: Promise<void>): Promise<string> => promise.then(() => "resolved", (e: { code?: string }) => String(e.code));

async function harness() {
  const { createStdioTransport } = await load();
  const clock = fakeScheduler();
  const source = new FakeSource();
  const sink = new FakeSink();
  const messages: InboundInfo[] = [];
  const events: string[] = [];
  const diagnostics: string[] = [];
  const transport: StdioTransport = createStdioTransport({
    source, sink, isStrictJsonText, scheduler: clock, diagnostic: (c) => { diagnostics.push(c); },
  });
  transport.onmessage = (_message, info) => { messages.push(info); };
  transport.onerror = (c) => { events.push(`error ${c}`); };
  transport.onclose = (reason) => { events.push(`close ${reason}`); };
  const listeners = (): number => ["drain", "error", "close"].reduce((n, e) => n + sink.listenerCount(e), 0)
    + ["data", "end", "error", "close"].reduce((n, e) => n + source.listenerCount(e), 0);
  return { clock, source, sink, messages, events, diagnostics, transport, listeners };
}

test("importing the transport modules starts nothing and touches no host stream, timer, clock or signal", async () => {
  const touched: string[] = [];
  const targets: [object, string][] = [
    ...["fetch", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "WebSocket"].map((n): [object, string] => [globalThis, n]),
    [Date, "now"], [Math, "random"], [performance, "now"],
    ...["log", "info", "warn", "error", "debug"].map((n): [object, string] => [console, n]),
    [process.stdout, "write"], [process.stderr, "write"], [process, "on"], [process, "once"], [process, "addListener"],
    [process, "exit"], [process, "kill"], [process, "chdir"],
  ];
  const signals = ["SIGINT", "SIGTERM", "SIGHUP", "SIGPIPE", "exit", "beforeExit", "uncaughtException", "unhandledRejection"];
  const listenersBefore = signals.map((s) => process.listenerCount(s));
  const resourcesBefore = process.getActiveResourcesInfo().slice().sort();
  const globalsBefore = Object.getOwnPropertyNames(globalThis).sort();
  const saved = targets.map(([o, name]) => Object.getOwnPropertyDescriptor(o, name));
  let stdio: typeof import("../src/stdio.ts");
  try {
    for (const [o, name] of targets) {
      Object.defineProperty(o, name, {
        configurable: true, writable: true, value: () => { touched.push(name); throw new Error(`ambient ${name}`); },
      });
    }
    stdio = await load();
    await import("../src/stdioReader.ts");
    await import("../src/stdioWriter.ts");
    // Construction is as quiet as import.
    stdio.createStdioTransport({ source: new FakeSource(), sink: new FakeSink(), isStrictJsonText, scheduler: fakeScheduler() });
  } finally {
    targets.forEach(([o, name], i) => {
      const d = saved[i];
      if (d === undefined) Reflect.deleteProperty(o, name);
      else Object.defineProperty(o, name, d);
    });
  }
  assert.deepEqual(touched, []);
  assert.deepEqual(signals.map((s) => process.listenerCount(s)), listenersBefore);
  assert.deepEqual(process.getActiveResourcesInfo().slice().sort(), resourcesBefore);
  assert.deepEqual(Object.getOwnPropertyNames(globalThis).sort(), globalsBefore);
  assert.deepEqual(Object.keys(stdio).sort(), ["STDIO_LIMITS", "StdioTransportError", "createStdioTransport"]);
  assert.deepEqual(stdio.STDIO_LIMITS, {
    maxQueuedFrames: 128, maxQueuedBytes: 4194304, softQueuedFrames: 16, softQueuedBytes: 1048576, stallMs: 30000,
    turnFrames: 64, turnBytes: 65536, lateInputBytes: 262144, diagnostics: 64,
  });
  assert.ok(Object.isFrozen(stdio.STDIO_LIMITS));
  // The transport stays internal: the package entry does not expose it.
  const entry = await import("../src/index.ts");
  assert.equal(Object.keys(entry).some((k) => /stdio/i.test(k)), false);
});

test("construction and a refused start leave the streams untouched; start attaches once", async () => {
  const { createStdioTransport } = await load();
  const source = new FakeSource();
  const sink = new FakeSink();
  const clock = fakeScheduler();
  const transport = createStdioTransport({ source, sink, isStrictJsonText, scheduler: clock });
  assert.equal(await code(transport.send(reply(1))), "not_started");
  assert.equal(await code(transport.start()), "no_handler");
  assert.equal(source.eventNames().length + sink.eventNames().length + source.calls + clock.size(), 0);
  const seen: unknown[] = [];
  transport.onmessage = (_m, info) => { seen.push(info.id); };
  assert.equal(await code(transport.start()), "resolved");
  assert.equal(await code(transport.start()), "already_started");
  assert.equal(await code(transport.start()), "already_started");
  assert.deepEqual(["data", "end", "error", "close"].map((e) => source.listenerCount(e)), [1, 1, 1, 1]);
  assert.deepEqual(["drain", "error", "close"].map((e) => sink.listenerCount(e)), [1, 1, 1]);
  assert.equal(source.paused, false);
  source.feed(request(1));
  assert.deepEqual(seen, [1]);
  await transport.close();
  assert.equal(await code(transport.start()), "closed");
  assert.equal(source.eventNames().length + sink.eventNames().length, 0);
});

test("close before start, and repeated close, notify exactly once and touch nothing", async () => {
  const h = await harness();
  await h.transport.close();
  await h.transport.close();
  assert.deepEqual(h.events, ["close closed"]);
  assert.equal(h.listeners() + h.source.calls + h.clock.size(), 0);
  assert.equal(await code(h.transport.start()), "closed");
  assert.equal(await code(h.transport.send(reply(1))), "closed");
  assert.deepEqual(h.sink.chunks, []);

  const s = await harness();
  await s.transport.start();
  await Promise.all([s.transport.close(), s.transport.close(), s.transport.close()]);
  s.source.emit("end");
  // After a clean close the transport holds no listener: a later stream error belongs to the stream's owner.
  assert.throws(() => s.sink.emit("error", new Error("late")), /late/);
  assert.deepEqual(s.events, ["close closed"]);
  assert.deepEqual(s.diagnostics, []);
  assert.equal(s.listeners(), 0);
  assert.equal(s.source.paused, true);
});

test("end of input stops intake and discards unsent results; requests in hand get no late reply", async () => {
  const h = await harness();
  await h.transport.start();
  h.sink.mode = "hold";
  h.source.feed(request(1) + request(2) + request(3) + '{"jsonrpc":"2.0","id":4,"met');
  assert.deepEqual(h.messages.map((m) => m.id), [1, 2, 3]);
  const sends = [1, 2].map((id) => code(h.transport.send(reply(id))));
  h.source.emit("end");
  assert.deepEqual(h.events, ["close input_end"]);
  assert.deepEqual(h.diagnostics, []);
  assert.deepEqual(await Promise.all(sends), ["input_end", "input_end"]);
  assert.equal(await code(h.transport.send(reply(3))), "closed");
  h.source.feed(request(5));
  assert.equal(h.messages.length, 3);
  assert.equal(h.sink.chunks.length, 1);
  assert.equal(h.clock.size(), 0);
  assert.equal(h.transport.stats().bufferedLineBytes, 0);
  h.sink.release();
  assert.equal(h.listeners(), 0);
});

test("input errors and an input close end the connection with a fixed reason, error before close", async () => {
  for (const [event, reason] of [["error", "input_error"], ["close", "input_closed"]] as const) {
    const h = await harness();
    await h.transport.start();
    h.source.feed(request(1) + '{"partial');
    h.source.emit(event, new Error("MARKER /secret"));
    assert.deepEqual(h.events, [`error ${reason}`, `close ${reason}`]);
    assert.deepEqual(h.diagnostics, [reason]);
    assert.equal(h.listeners() + h.clock.size(), 0);
    assert.equal(h.transport.stats().bufferedLineBytes, 0);
    assert.equal(await code(h.transport.send(reply(1))), "closed");
  }
});

test("a message callback that throws, rejects or disappears ends the connection; later frames are not delivered", async () => {
  const kinds: [string, (h: Awaited<ReturnType<typeof harness>>) => void][] = [
    ["throw", (h) => { h.transport.onmessage = (_m, info) => { h.messages.push(info); throw new Error("MARKER"); }; }],
    ["reject", (h) => { h.transport.onmessage = (_m, info) => { h.messages.push(info); return Promise.reject(new Error("MARKER")); }; }],
    ["thenable", (h) => { h.transport.onmessage = (_m, info) => { h.messages.push(info); return { then(_ok: unknown, no: () => void): void { no(); } }; }; }],
    ["removed", (h) => { h.transport.onmessage = undefined; }],
  ];
  for (const [kind, arrange] of kinds) {
    const h = await harness();
    await h.transport.start();
    arrange(h);
    h.source.feed(request(1) + request(2));
    await tick();
    assert.deepEqual(h.events, ["error callback_failed", "close callback_failed"], kind);
    assert.deepEqual(h.diagnostics, ["callback_failed"], kind);
    // A synchronous failure stops the turn at once. An asynchronous one may let the same turn finish first.
    assert.ok(h.messages.length <= (kind === "reject" ? 2 : kind === "removed" ? 0 : 1), kind);
    assert.equal(h.listeners() + h.clock.size(), 0, kind);
    h.source.feed(request(3));
    assert.ok(h.messages.every((m) => m.id !== 3), kind);
  }
  // A callback may return a promise that fulfils, or any plain value.
  const ok = await harness();
  await ok.transport.start();
  ok.transport.onmessage = (_m, info) => { ok.messages.push(info); return info.id === 1 ? Promise.resolve(1) : { then: 5 }; };
  ok.source.feed(request(1) + request(2));
  await tick();
  assert.deepEqual(ok.events, []);
  assert.equal(ok.messages.length, 2);
});

test("error and close callbacks that throw, and a throwing diagnostic sink, are contained", async () => {
  const { createStdioTransport, STDIO_LIMITS } = await load();
  const h = await harness();
  await h.transport.start();
  let closes = 0;
  h.transport.onerror = () => { throw new Error("MARKER"); };
  h.transport.onclose = () => { closes++; throw new Error("MARKER"); };
  h.source.emit("error", new Error("MARKER"));
  h.source.emit("end");
  await h.transport.close();
  assert.equal(closes, 1);
  assert.deepEqual(h.diagnostics, ["input_error", "handler_failed", "handler_failed"]);
  assert.equal(h.listeners(), 0);

  // A sink that throws is called no more often than the cap, and its failure goes nowhere.
  let calls = 0;
  const source = new FakeSource();
  const t = createStdioTransport({
    source, sink: new FakeSink(), isStrictJsonText, scheduler: fakeScheduler(), diagnostic: () => { calls++; throw new Error("MARKER"); },
  });
  t.onmessage = () => {};
  t.onerror = () => { throw new Error("MARKER"); };
  t.onclose = () => { throw new Error("MARKER"); };
  await t.start();
  source.emit("error", new Error("MARKER"));
  assert.equal(calls, 3);
  assert.equal(t.stats().diagnostics, 3);
  assert.ok(calls <= STDIO_LIMITS.diagnostics);
});

test("asynchronous failures of the diagnostic sink and of the error and close callbacks are contained", async () => {
  const { createStdioTransport } = await load();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const fail = async (): Promise<void> => { throw new Error("MARKER /home/secret/path"); };
  // A thenable that reports its failure twice and then throws still counts as one failure.
  const twice = (): unknown => ({ then(_ok: unknown, no: () => void): void { no(); no(); throw new Error("MARKER"); } });
  const expected: Record<string, string[]> = {
    diagnostic: ["input_error"],
    onerror: ["input_error", "handler_failed"],
    onclose: ["input_error", "handler_failed"],
    thenable: ["input_error", "handler_failed", "handler_failed"],
  };
  try {
    for (const role of Object.keys(expected)) {
      const source = new FakeSource();
      const sink = new FakeSink();
      const clock = fakeScheduler();
      const seen: string[] = [];
      const calls: string[] = [];
      const transport = createStdioTransport({
        source, sink, isStrictJsonText, scheduler: clock,
        diagnostic: (c) => { seen.push(c); return role === "diagnostic" ? fail() : undefined; },
      });
      transport.onmessage = () => {};
      transport.onerror = (c) => { calls.push(`error ${c}`); return (role === "onerror" ? fail() : role === "thenable" ? twice() : undefined) as void; };
      transport.onclose = (reason) => { calls.push(`close ${reason}`); return (role === "onclose" ? fail() : role === "thenable" ? twice() : undefined) as void; };
      await transport.start();
      source.feed(`${request(1)}{"partial`);
      source.emit("error", new Error("MARKER input"));
      // The terminal decision is made once and synchronously, whatever the callbacks do later.
      assert.deepEqual(calls, ["error input_error", "close input_error"], role);
      for (let i = 0; i < 5; i++) await tick();
      await transport.close();
      source.emit("end");
      for (let i = 0; i < 5; i++) await tick();
      assert.deepEqual(seen, expected[role], role);
      assert.deepEqual(calls, ["error input_error", "close input_error"], role);
      assert.equal(transport.stats().diagnostics, seen.length, role);
      assert.equal(source.eventNames().length + sink.eventNames().length + clock.size(), 0, role);
      assert.equal(transport.stats().bufferedLineBytes, 0, role);
      assert.equal(await code(transport.send(reply(1))), "closed", role);
      assert.equal(JSON.stringify(seen).includes("MARKER"), false, role);
    }
    for (let i = 0; i < 5; i++) await tick();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test("closing from inside the message callback stops delivery of the rest of the chunk", async () => {
  const h = await harness();
  await h.transport.start();
  const seen: unknown[] = [];
  h.transport.onmessage = (_m, info) => {
    seen.push(info.id);
    void h.transport.send(reply(info.id));
    if (info.id === 2) void h.transport.close();
  };
  h.source.feed(request(1) + request(2) + request(3) + "{bad\n");
  h.clock.advance(1000);
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(h.sink.ids(), [1, 2]);
  assert.deepEqual(h.events, ["close closed"]);
  assert.equal(h.transport.stats().heldInputBytes, 0);
  assert.equal(h.listeners() + h.clock.size(), 0);
});

test("cancellations are delivered under load while output is blocked, and withhold the queued replies", async () => {
  const h = await harness();
  await h.transport.start();
  const controllers = new Map<unknown, AbortController>();
  const outcomes: Promise<string>[] = [];
  h.transport.onmessage = (_m, info) => {
    h.messages.push(info);
    if (info.cancels !== undefined) { controllers.get(info.cancels)?.abort("call_ended"); return; }
    if (info.id !== undefined) controllers.set(info.id, new AbortController());
  };
  h.source.feed([1, 2, 3, 4, 5, 6, 7, 8].map((id) => request(id)).join(""));
  assert.equal(controllers.size, 8);
  // The peer stops reading. Eight replies are prepared: one is handed over, seven wait.
  h.sink.mode = "hold";
  h.sink.accept = false;
  for (const [id, controller] of controllers) outcomes.push(code(h.transport.send(reply(id), { signal: controller.signal })));
  assert.equal(h.transport.stats().queuedFrames, 7);
  assert.equal(h.source.paused, true);
  // Cancellations that were already on their way still arrive, typed, in order, with their own intake time.
  h.clock.advance(250);
  h.source.feed(cancel(2) + cancel("2") + cancel(4) + cancel(1) + cancel(99) + cancel(6) + cancel(8));
  assert.deepEqual(h.messages.slice(8).map((m) => m.cancels), [2, "2", 4, 1, 99, 6, 8]);
  assert.ok(h.messages.slice(8).every((m) => m.receivedAt === 250 && m.id === undefined));
  assert.equal(h.transport.stats().queuedFrames, 3);
  assert.equal(h.transport.stats().framesDropped, 4);
  while (h.sink.release()) { /* the peer reads again */ }
  assert.deepEqual(await Promise.all(outcomes), new Array(8).fill("resolved"));
  // Request 1 was already handed over when its cancellation arrived: those bytes cannot be recalled.
  assert.deepEqual(h.sink.ids(), [1, 3, 5, 7]);
  assert.equal(h.source.paused, false);
  assert.deepEqual(h.events, []);
  assert.equal(h.clock.size(), 0);
});

test("every way a connection ends releases listeners, timers, buffers and queued sends", async () => {
  const { STDIO_LIMITS } = await load();
  const endings: [string, (h: Awaited<ReturnType<typeof harness>>) => void, string][] = [
    ["close()", (h) => { void h.transport.close(); }, "closed"],
    ["end of input", (h) => { h.source.emit("end"); }, "input_end"],
    ["input error", (h) => { h.source.emit("error", new Error("x")); }, "input_error"],
    ["input close", (h) => { h.source.emit("close"); }, "input_closed"],
    ["output error", (h) => { h.sink.emit("error", new Error("x")); }, "output_error"],
    ["output close", (h) => { h.sink.emit("close"); }, "output_closed"],
    ["stall", (h) => { h.clock.advance(STDIO_LIMITS.stallMs); }, "output_stalled"],
    ["text input", (h) => { h.source.emit("data", "text"); }, "input_not_bytes"],
  ];
  for (const [name, end, reason] of endings) {
    const h = await harness();
    await h.transport.start();
    h.sink.mode = "hold";
    h.sink.accept = false;
    const signal = new AbortController().signal;
    const sends = [1, 2, 3].map((id) => code(h.transport.send(reply(id), { signal })));
    h.source.feed(`${request(1)}{"partial":`);
    // One timer for the stall cutoff; the request waits behind blocked output.
    assert.equal(h.clock.size(), 1, name);
    assert.equal(h.messages.length, 0, name);
    end(h);
    assert.deepEqual(await Promise.all(sends), [reason, reason, reason], name);
    assert.equal(h.events.at(-1), `close ${reason}`, name);
    assert.equal(h.events.filter((e) => e.startsWith("close")).length, 1, name);
    assert.equal(h.clock.size(), 0, name);
    const stats = h.transport.stats();
    assert.deepEqual(
      [stats.queuedFrames, stats.queuedBytes, stats.activeBytes, stats.heldInputBytes, stats.bufferedLineBytes], [0, 0, 0, 0, 0], name,
    );
    // The one write that was handed over is still owed its callback; with it the last listener goes.
    h.sink.release();
    assert.equal(h.listeners(), 0, name);
    assert.equal(h.messages.length, 0, name);
    // Nothing reacts any more.
    h.source.feed(request(2));
    h.clock.advance(10 * STDIO_LIMITS.stallMs);
    void h.transport.close();
    assert.equal(h.events.filter((e) => e.startsWith("close")).length, 1, name);
    assert.equal(h.sink.chunks.length, 1, name);
  }
});

test("no path leaves a rejection unhandled", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    for (const end of ["close", "end", "error", "stall", "throw"]) {
      const h = await harness();
      await h.transport.start();
      h.sink.mode = "hold";
      h.sink.accept = false;
      // Refusals are answered by the transport itself: their sends have no caller to catch them.
      h.source.feed("{bad\n".repeat(40));
      if (end === "throw") { h.sink.accept = true; h.sink.write = () => { throw new Error("x"); }; }
      h.sink.release();
      if (end === "close") await h.transport.close();
      else if (end === "end") h.source.emit("end");
      else if (end === "error") h.sink.emit("error", new Error("x"));
      else if (end === "stall") h.clock.advance(60000);
      assert.equal(h.events.filter((e) => e.startsWith("close")).length, 1, end);
      void h.transport.start().catch(() => {});
    }
    for (let i = 0; i < 5; i++) await tick();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
});

test("repeated cycles and bursts stay inside fixed ceilings and return to an empty state", async (t) => {
  const { STDIO_LIMITS } = await load();
  const h = await harness();
  await h.transport.start();
  const pending = new Map<unknown, AbortController>();
  let sendFailures = 0;
  h.transport.onmessage = (_m, info) => {
    if (info.cancels !== undefined) { pending.get(info.cancels)?.abort("call_ended"); pending.delete(info.cancels); return; }
    if (info.id === undefined) return;
    const controller = new AbortController();
    pending.set(info.id, controller);
    h.transport.send(reply(info.id), { signal: controller.signal }).then(() => { pending.delete(info.id); }, () => { sendFailures++; });
  };
  const cycles = 2000;
  let fed = 0;
  let peakTimers = 0;
  for (let cycle = 0; cycle < cycles; cycle++) {
    // Each cycle: a burst of requests, refusals and noise, in one chunk or in fragments, sometimes against a blocked peer.
    const blocked = cycle % 4 === 3;
    h.sink.mode = blocked ? "hold" : "sync";
    h.sink.accept = !blocked;
    const base = cycle * 16;
    let burst = "";
    for (let i = 0; i < 16; i++) burst += i % 5 === 4 ? "{bad\n" : request(base + i);
    burst += cancel(base) + cancel(base + 1) + "\n\r\n" + "x".repeat(cycle % 3 === 0 ? 20000 : 10) + "\n";
    if (cycle % 2 === 0) h.source.feed(burst);
    else for (let at = 0; at < burst.length; at += 97) h.source.feed(burst.slice(at, at + 97));
    fed += burst.length;
    h.clock.advance(1);
    peakTimers = Math.max(peakTimers, h.clock.size());
    while (h.sink.release()) h.clock.advance(1);
    h.clock.advance(1);
    const stats = h.transport.stats();
    assert.ok(stats.queuedFrames <= STDIO_LIMITS.softQueuedFrames + 1);
    assert.ok(stats.bufferedLineBytes <= 16384);
    assert.equal(stats.heldInputBytes, 0);
    assert.equal(h.clock.size(), 0);
  }
  await tick();
  const stats = h.transport.stats();
  // 13 requests, 3 malformed lines, 2 cancellations and one "\r" line (a parse error) per cycle; every third cycle
  // adds an oversized line, the others a short malformed one.
  assert.equal(stats.framesDelivered, cycles * 15);
  assert.equal(stats.framesRejected, cycles * 5);
  assert.equal(stats.framesWritten + stats.framesDropped, cycles * 18);
  assert.equal(stats.bytesRead, fed);
  assert.deepEqual([stats.queuedFrames, stats.queuedBytes, stats.activeBytes, stats.heldInputBytes], [0, 0, 0, 0]);
  assert.equal(sendFailures, 0);
  assert.equal(pending.size, 0);
  assert.ok(stats.peakQueuedFrames <= STDIO_LIMITS.softQueuedFrames + 1);
  assert.ok(stats.peakQueuedBytes <= STDIO_LIMITS.softQueuedBytes);
  assert.ok(stats.peakHeldInputBytes <= 32768);
  assert.ok(peakTimers <= 2);
  assert.equal(h.listeners(), 7);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.diagnostics, []);
  t.diagnostic(`cycles=${String(cycles)} bytesRead=${String(stats.bytesRead)} delivered=${String(stats.framesDelivered)} rejected=${String(stats.framesRejected)} written=${String(stats.framesWritten)} dropped=${String(stats.framesDropped)} peakQueuedFrames=${String(stats.peakQueuedFrames)} peakQueuedBytes=${String(stats.peakQueuedBytes)} peakHeldInputBytes=${String(stats.peakHeldInputBytes)} peakTimers=${String(peakTimers)}`);
  await h.transport.close();
  assert.equal(h.listeners(), 0);
});

test("an ended transport is not kept alive by the streams it used", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  const { createStdioTransport } = await load();
  const source = new FakeSource();
  const sink = new FakeSink();
  sink.mode = "hold";
  const clock = fakeScheduler();
  const refs: WeakRef<object>[] = [];
  const live = createStdioTransport({ source: new FakeSource(), sink: new FakeSink(), isStrictJsonText, scheduler: clock });
  refs.push(new WeakRef(live));
  await (async () => {
    for (const end of ["close", "end", "stall"]) {
      const transport = createStdioTransport({ source, sink, isStrictJsonText, scheduler: clock });
      const handler = (): void => {};
      transport.onmessage = handler;
      await transport.start();
      transport.send({ pad: "a".repeat(400000) }).catch(() => {});
      transport.send({ pad: "b".repeat(400000) }).catch(() => {});
      source.feed(`${request(1)}{"partial":`);
      if (end === "close") await transport.close();
      else if (end === "end") source.emit("end");
      else clock.advance(30000);
      // The write that was handed over completes late.
      sink.release();
      refs.push(new WeakRef(transport), new WeakRef(handler));
    }
  })();
  sink.chunks = [];
  for (let i = 0; i < 10; i++) { await tick(); gc(); }
  assert.equal(refs[0]?.deref(), live);
  assert.deepEqual(refs.slice(1).map((r) => r.deref()), new Array(6).fill(undefined));
  assert.equal(source.eventNames().length + sink.eventNames().length + clock.size(), 0);
});
