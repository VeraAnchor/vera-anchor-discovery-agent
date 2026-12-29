// Outbound half of the stdio transport: one frame per line, bounded backlog, backpressure, stall cutoff, cancellation
// before the handoff and failure paths. Offline. Synthetic sinks and a manual scheduler, plus real host streams once.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { isStrictJsonText } from "../../evidence-client/src/index.ts";
import { LIMITS } from "../src/schemas.ts";
import { createStdioTransport, STDIO_LIMITS, StdioTransportError } from "../src/stdio.ts";
import type { ByteSink, ByteSource, StdioTransport } from "../src/stdio.ts";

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
  pause(): this { this.paused = true; return this; }
  resume(): this { this.paused = false; return this; }
  feed(data: string): void { this.emit("data", Buffer.from(data, "utf8")); }
}

class FakeSink extends EventEmitter {
  chunks: Uint8Array[] = [];
  mode: "sync" | "hold" | "async" = "hold";
  accept = true;
  destroyed = false;
  throws = false;
  held: ((error?: Error | null) => void)[] = [];
  write(chunk: Uint8Array, callback: (error?: Error | null) => void): boolean {
    if (this.throws) throw new Error("MARKER /home/secret/path token=abc");
    this.chunks.push(chunk);
    if (this.mode === "sync") callback(null);
    else if (this.mode === "hold") this.held.push(callback);
    else setImmediate(() => { callback(null); if (!this.accept) this.emit("drain"); });
    return this.accept;
  }
  lines(): string[] {
    const text = Buffer.concat(this.chunks).toString("utf8");
    assert.ok(text === "" || text.endsWith("\n"));
    return text === "" ? [] : text.slice(0, -1).split("\n");
  }
  complete(error?: Error): void {
    const callback = this.held.shift();
    assert.ok(callback !== undefined);
    callback(error ?? null);
  }
}

class FakeSignal {
  aborted = false;
  added = 0;
  removed = 0;
  private readonly listeners = new Set<() => void>();
  addEventListener(_type: string, listener: () => void): void { this.listeners.add(listener); this.added++; }
  removeEventListener(_type: string, listener: () => void): void { if (this.listeners.delete(listener)) this.removed++; }
  abort(): void {
    this.aborted = true;
    for (const listener of [...this.listeners]) { this.listeners.delete(listener); listener(); }
  }
  live(): number { return this.listeners.size; }
  signal(): AbortSignal { return this as unknown as AbortSignal; }
}

interface Tracked { state: "pending" | "resolved" | string; settlements: number }

function track(promise: Promise<void>): Tracked {
  const tracked: Tracked = { state: "pending", settlements: 0 };
  promise.then(
    () => { tracked.state = "resolved"; tracked.settlements++; },
    (error: unknown) => {
      assert.ok(error instanceof StdioTransportError);
      assert.equal(error.message, error.code);
      tracked.state = error.code;
      tracked.settlements++;
    },
  );
  return tracked;
}

const tick = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
const states = (list: Tracked[]): string[] => list.map((t) => t.state);

async function started() {
  const clock = fakeScheduler();
  const source = new FakeSource();
  const sink = new FakeSink();
  const errors: string[] = [];
  const closes: string[] = [];
  const diagnostics: string[] = [];
  const transport: StdioTransport = createStdioTransport({
    source, sink, isStrictJsonText, scheduler: clock, diagnostic: (code) => { diagnostics.push(code); },
  });
  transport.onmessage = () => {};
  transport.onerror = (code) => { errors.push(code); };
  transport.onclose = (reason) => { closes.push(reason); };
  await transport.start();
  const listeners = (): number => ["drain", "error", "close"].reduce((n, e) => n + sink.listenerCount(e), 0)
    + ["data", "end", "error", "close"].reduce((n, e) => n + source.listenerCount(e), 0);
  return { clock, source, sink, errors, closes, diagnostics, transport, listeners };
}

const reply = (id: number, pad = ""): object => ({ jsonrpc: "2.0", id, result: { pad } });
// A reply whose serialized form is exactly `bytes` UTF-8 bytes.
const replyOf = (id: number, bytes: number): object => reply(id, "a".repeat(bytes - Buffer.byteLength(JSON.stringify(reply(id)))));

test("the outbound bound is inclusive and excludes the LF; one byte more is refused whole", async () => {
  const h = await started();
  h.sink.mode = "sync";
  const exact = replyOf(1, LIMITS.outboundBytes);
  await h.transport.send(exact);
  assert.equal(h.sink.chunks.length, 1);
  assert.equal(h.sink.chunks[0]?.length, 524289);
  assert.equal(h.sink.chunks[0]?.[524288], 0x0a);
  assert.deepEqual(JSON.parse(h.sink.lines()[0] as string), exact);
  const over = track(h.transport.send(replyOf(2, LIMITS.outboundBytes + 1)));
  // Multibyte text is measured in bytes, not characters.
  const wide = track(h.transport.send(reply(3, "€".repeat(174763))));
  await tick();
  assert.deepEqual(states([over, wide]), ["too_large", "too_large"]);
  assert.equal(h.sink.chunks.length, 1);
  assert.deepEqual(h.closes, []);
  await h.transport.send(reply(4, "€".repeat(174700)));
  assert.equal(h.sink.chunks.length, 2);
  assert.equal(h.transport.stats().bytesWritten, 524289 + Buffer.byteLength(JSON.stringify(reply(4, "€".repeat(174700)))) + 1);
});

test("values that cannot be serialized are refused without ending the connection", async () => {
  const h = await started();
  h.sink.mode = "sync";
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const refused = [
    track(h.transport.send(cyclic)), track(h.transport.send({ n: 1n })), track(h.transport.send(undefined)),
    track(h.transport.send(() => 1)), track(h.transport.send({ toJSON() { throw new Error("MARKER"); } })),
  ];
  await tick();
  assert.deepEqual(states(refused), new Array(5).fill("unserializable"));
  assert.deepEqual(h.sink.chunks, []);
  await h.transport.send({ text: "line\nbreak \u2028 \ud800" });
  // An embedded line break is escaped by serialization: one message is always one line.
  assert.deepEqual(h.sink.lines(), ['{"text":"line\\nbreak \u2028 \\ud800"}']);
  assert.deepEqual(h.closes, []);
});

test("concurrent sends are written whole, in call order, one write per frame", async () => {
  const h = await started();
  h.sink.mode = "async";
  const sent = Array.from({ length: 200 }, (_, i) => reply(i, "é€😀".repeat(i % 37)));
  for (let i = 0; i < 200; i += 100) {
    h.sink.accept = i === 0;
    await Promise.all(sent.slice(i, i + 100).map((m) => h.transport.send(m)));
  }
  assert.equal(h.sink.chunks.length, 200);
  assert.ok(h.sink.chunks.every((c) => c[c.length - 1] === 0x0a && c.indexOf(0x0a) === c.length - 1));
  assert.deepEqual(h.sink.lines().map((l) => JSON.parse(l) as object), sent);
  const stats = h.transport.stats();
  assert.equal(stats.framesWritten, 200);
  assert.equal(stats.queuedFrames, 0);
  assert.equal(stats.queuedBytes, 0);
  assert.equal(stats.activeBytes, 0);
  assert.equal(h.clock.size(), 0);
});

test("a refused write waits for drain; neither the callback nor the drain alone releases the next frame", async () => {
  const h = await started();
  h.sink.accept = false;
  const sends = [1, 2, 3].map((i) => track(h.transport.send(reply(i))));
  assert.equal(h.sink.chunks.length, 1);
  assert.equal(h.source.paused, true);
  h.sink.complete();
  await tick();
  assert.deepEqual(states(sends), ["resolved", "pending", "pending"]);
  assert.equal(h.sink.chunks.length, 1);
  h.sink.emit("drain");
  assert.equal(h.sink.chunks.length, 2);
  // Drain first, callback later: the third frame still waits for the callback of the second.
  h.sink.emit("drain");
  assert.equal(h.sink.chunks.length, 2);
  h.sink.accept = true;
  h.sink.complete();
  assert.equal(h.sink.chunks.length, 3);
  h.sink.complete();
  await tick();
  assert.deepEqual(states(sends), ["resolved", "resolved", "resolved"]);
  assert.equal(h.source.paused, false);
  assert.equal(h.clock.size(), 0);
  assert.deepEqual(h.sink.lines().map((l) => (JSON.parse(l) as { id: number }).id), [1, 2, 3]);
});

test("a reader that never drains ends the connection at the stall cutoff, not before", async () => {
  const h = await started();
  h.sink.accept = false;
  const sends = [1, 2, 3].map((i) => track(h.transport.send(reply(i))));
  h.sink.complete();
  assert.equal(h.clock.size(), 1);
  h.clock.advance(STDIO_LIMITS.stallMs - 1);
  assert.deepEqual(h.closes, []);
  h.clock.advance(1);
  await tick();
  assert.deepEqual(h.closes, ["output_stalled"]);
  assert.deepEqual(h.errors, ["output_stalled"]);
  assert.deepEqual(h.diagnostics, ["output_stalled"]);
  assert.deepEqual(states(sends), ["resolved", "output_stalled", "output_stalled"]);
  assert.ok(sends.every((s) => s.settlements === 1));
  assert.equal(h.sink.chunks.length, 1);
  assert.equal(h.clock.size(), 0);
  assert.equal(h.listeners(), 0);
  assert.equal(h.transport.stats().queuedBytes, 0);
  h.sink.emit("drain");
  h.clock.advance(120000);
  await tick();
  assert.equal(h.sink.chunks.length, 1);
  assert.deepEqual(h.closes, ["output_stalled"]);
});

test("a write callback that never arrives is a stall even when the write was accepted", async () => {
  const h = await started();
  h.sink.accept = true;
  const sends = [1, 2].map((i) => track(h.transport.send(reply(i))));
  assert.equal(h.sink.chunks.length, 1);
  h.clock.advance(STDIO_LIMITS.stallMs - 1);
  assert.deepEqual(h.closes, []);
  h.clock.advance(1);
  await tick();
  assert.deepEqual(h.closes, ["output_stalled"]);
  assert.deepEqual(states(sends), ["output_stalled", "output_stalled"]);
  assert.equal(h.clock.size(), 0);
  // The callback is still owed, so one inert guard stays until it arrives; then nothing is left.
  assert.equal(h.sink.listenerCount("error"), 1);
  h.sink.complete();
  await tick();
  assert.equal(h.listeners(), 0);
  assert.deepEqual(states(sends), ["output_stalled", "output_stalled"]);
  assert.ok(sends.every((s) => s.settlements === 1));
});

test("progress restarts the stall clock; an idle transport holds no timer", async () => {
  const h = await started();
  assert.equal(h.clock.size(), 0);
  const sends = [1, 2, 3].map((i) => track(h.transport.send(reply(i))));
  for (let i = 0; i < 3; i++) {
    h.clock.advance(STDIO_LIMITS.stallMs - 1);
    assert.deepEqual(h.closes, []);
    assert.equal(h.clock.size(), 1);
    h.sink.complete();
  }
  await tick();
  assert.deepEqual(states(sends), ["resolved", "resolved", "resolved"]);
  assert.equal(h.clock.size(), 0);
  h.clock.advance(10 * STDIO_LIMITS.stallMs);
  assert.deepEqual(h.closes, []);
});

test("the pending frame count is bounded; the frame beyond it ends the connection", async () => {
  const h = await started();
  const sends = Array.from({ length: 1 + STDIO_LIMITS.maxQueuedFrames }, (_, i) => track(h.transport.send(reply(i))));
  assert.equal(h.transport.stats().queuedFrames, 128);
  assert.equal(h.transport.stats().peakQueuedFrames, 128);
  assert.deepEqual(h.closes, []);
  const extra = track(h.transport.send(reply(999)));
  await tick();
  assert.deepEqual(h.closes, ["output_backlog"]);
  assert.deepEqual(h.diagnostics, ["output_backlog"]);
  assert.equal(extra.state, "output_backlog");
  assert.ok(sends.every((s) => s.state === "output_backlog" && s.settlements === 1));
  assert.equal(h.sink.chunks.length, 1);
  assert.equal(h.transport.stats().queuedFrames, 0);
  assert.equal(h.transport.stats().queuedBytes, 0);
  assert.equal(h.clock.size(), 0);
});

test("pending bytes are bounded: eight maximum frames fit in all, a ninth ends the connection", async () => {
  const h = await started();
  const sends = Array.from({ length: 8 }, (_, i) => track(h.transport.send(replyOf(i, LIMITS.outboundBytes))));
  const stats = h.transport.stats();
  assert.equal(stats.activeBytes, 524289);
  assert.equal(stats.queuedFrames, 7);
  assert.equal(stats.queuedBytes, 7 * 524289);
  assert.ok(stats.queuedBytes <= STDIO_LIMITS.maxQueuedBytes);
  assert.equal(h.source.paused, true);
  // A small frame still fits; the ninth maximum frame does not.
  const small = track(h.transport.send(reply(100)));
  assert.deepEqual(h.closes, []);
  const ninth = track(h.transport.send(replyOf(8, LIMITS.outboundBytes)));
  await tick();
  assert.deepEqual(h.closes, ["output_backlog"]);
  assert.deepEqual(states([...sends, small, ninth]), new Array(10).fill("output_backlog"));
  assert.equal(h.transport.stats().queuedBytes, 0);
  assert.equal(h.transport.stats().peakQueuedBytes, 7 * 524289 + Buffer.byteLength(JSON.stringify(reply(100))) + 1);
});

test("a write that throws ends the connection and leaks nothing of the exception", async () => {
  const h = await started();
  h.sink.throws = true;
  const first = track(h.transport.send(reply(1)));
  const second = track(h.transport.send(reply(2)));
  await tick();
  assert.deepEqual(states([first, second]), ["output_error", "closed"]);
  assert.deepEqual(h.closes, ["output_error"]);
  assert.deepEqual(h.diagnostics, ["output_error"]);
  assert.equal(JSON.stringify([h.errors, h.closes, h.diagnostics]).includes("MARKER"), false);
  assert.equal(h.listeners(), 0);
  assert.equal(h.clock.size(), 0);
});

test("asynchronous write failures, EPIPE, error events, close and a destroyed sink each end the connection once", async () => {
  const epipe = Object.assign(new Error("write EPIPE MARKER"), { code: "EPIPE" });
  const cases: [string, (h: Awaited<ReturnType<typeof started>>) => void, string, number][] = [
    ["callback error", (h) => { h.sink.complete(new Error("MARKER")); }, "output_error", 1],
    ["callback EPIPE", (h) => { h.sink.complete(epipe); }, "output_epipe", 1],
    ["error event", (h) => { h.sink.emit("error", new Error("MARKER")); }, "output_error", 1],
    ["error event EPIPE", (h) => { h.sink.emit("error", epipe); }, "output_epipe", 1],
    ["close event", (h) => { h.sink.emit("close"); }, "output_closed", 0],
  ];
  for (const [name, act, reason, guards] of cases) {
    const h = await started();
    const sends = [1, 2, 3].map((i) => track(h.transport.send(reply(i))));
    act(h);
    await tick();
    assert.deepEqual(states(sends), [reason, reason, reason], name);
    assert.ok(sends.every((s) => s.settlements === 1), name);
    assert.deepEqual(h.closes, [reason], name);
    assert.deepEqual(h.errors, [reason], name);
    assert.deepEqual(h.diagnostics, [reason], name);
    assert.equal(h.clock.size(), 0, name);
    assert.equal(h.sink.chunks.length, 1, name);
    // A failure reported for handed-over bytes may be followed by an "error" event: it must not go unhandled.
    assert.equal(h.sink.listenerCount("error"), guards, name);
    if (guards === 1) {
      h.sink.emit("error", new Error("late MARKER"));
      if (name.startsWith("error event")) h.sink.complete(new Error("late"));
      h.sink.emit("close");
    }
    assert.equal(h.listeners(), 0, name);
    assert.deepEqual(h.closes, [reason], name);
    assert.equal(track(h.transport.send(reply(9))).settlements, 0);
    await tick();
  }
  const gone = await started();
  gone.sink.destroyed = true;
  const refused = track(gone.transport.send(reply(1)));
  await tick();
  assert.equal(refused.state, "output_closed");
  assert.deepEqual(gone.closes, ["output_closed"]);
  assert.deepEqual(gone.sink.chunks, []);
});

test("a queued send whose signal aborts is withheld, settles, frees its accounting and detaches its listener", async () => {
  const h = await started();
  const signals = [new FakeSignal(), new FakeSignal(), new FakeSignal(), new FakeSignal()];
  const sends = signals.map((s, i) => track(h.transport.send(reply(i, "x".repeat(1000)), { signal: s.signal() })));
  // The first frame went straight to the sink: no listener was needed, and an abort cannot recall it.
  assert.deepEqual(signals.map((s) => s.live()), [0, 1, 1, 1]);
  const before = h.transport.stats();
  assert.equal(before.queuedFrames, 3);
  signals[0]?.abort();
  signals[2]?.abort();
  await tick();
  assert.deepEqual(states(sends), ["pending", "pending", "resolved", "pending"]);
  const after = h.transport.stats();
  assert.equal(after.queuedFrames, 2);
  assert.equal(after.queuedBytes, before.queuedBytes - Buffer.byteLength(JSON.stringify(reply(2, "x".repeat(1000)))) - 1);
  assert.equal(after.framesDropped, 1);
  assert.deepEqual(signals.map((s) => s.live()), [0, 1, 0, 1]);
  // The check is repeated at the handoff: a signal that is aborted without an event having fired is still honored.
  (signals[1] as FakeSignal).aborted = true;
  h.sink.complete();
  assert.equal(h.sink.chunks.length, 2);
  h.sink.complete();
  await tick();
  assert.deepEqual(states(sends), ["resolved", "resolved", "resolved", "resolved"]);
  assert.ok(sends.every((s) => s.settlements === 1));
  assert.deepEqual(h.sink.lines().map((l) => (JSON.parse(l) as { id: number }).id), [0, 3]);
  assert.deepEqual(signals.map((s) => s.live()), [0, 0, 0, 0]);
  assert.deepEqual(signals.map((s) => s.added - s.removed), [0, 0, 1, 0]);
  assert.equal(h.transport.stats().framesDropped, 2);
  assert.equal(h.transport.stats().framesWritten, 2);
  // Aborting after the fact is inert.
  for (const s of signals) s.abort();
  await tick();
  assert.deepEqual(h.closes, []);
  assert.equal(h.clock.size(), 0);
});

test("cancellation is honored after backpressure and with a real AbortController; closing detaches listeners", async () => {
  const h = await started();
  h.sink.accept = false;
  const controllers = [new AbortController(), new AbortController(), new AbortController()];
  const sends = controllers.map((c, i) => track(h.transport.send(reply(i), { signal: c.signal })));
  const already = new AbortController();
  already.abort();
  const never = track(h.transport.send(reply(7), { signal: already.signal }));
  h.sink.complete();
  controllers[1]?.abort("call_ended");
  h.sink.emit("drain");
  await tick();
  assert.deepEqual(states([...sends, never]), ["resolved", "resolved", "pending", "resolved"]);
  assert.deepEqual(h.sink.lines().map((l) => (JSON.parse(l) as { id: number }).id), [0, 2]);
  const queued = new FakeSignal();
  const last = track(h.transport.send(reply(8), { signal: queued.signal() }));
  assert.equal(queued.live(), 1);
  await h.transport.close();
  await tick();
  assert.equal(queued.live(), 0);
  assert.deepEqual(states([sends[2] as Tracked, last]), ["closed", "closed"]);
  assert.equal(h.transport.stats().framesDropped, 2);
});

test("closing with writes pending settles each send once and ignores the late callback", async () => {
  const h = await started();
  const sends = [1, 2, 3].map((i) => track(h.transport.send(reply(i))));
  await h.transport.close();
  await tick();
  assert.deepEqual(states(sends), ["closed", "closed", "closed"]);
  assert.deepEqual(h.closes, ["closed"]);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.diagnostics, []);
  assert.equal(h.clock.size(), 0);
  assert.equal(h.sink.listenerCount("error"), 1);
  h.sink.complete();
  h.sink.emit("drain");
  await tick();
  assert.equal(h.listeners(), 0);
  assert.equal(h.sink.chunks.length, 1);
  assert.ok(sends.every((s) => s.settlements === 1));
  const late = track(h.transport.send(reply(4)));
  await tick();
  assert.equal(late.state, "closed");
  assert.equal(h.sink.chunks.length, 1);
});

test("a sink that calls back twice or within the write settles each send exactly once", async () => {
  const h = await started();
  const write = h.sink.write.bind(h.sink);
  h.sink.write = (chunk, callback) => write(chunk, () => { callback(null); callback(null); callback(new Error("again")); });
  h.sink.mode = "sync";
  const sends = [1, 2, 3].map((i) => track(h.transport.send(reply(i))));
  await tick();
  assert.deepEqual(states(sends), ["resolved", "resolved", "resolved"]);
  assert.ok(sends.every((s) => s.settlements === 1));
  assert.equal(h.sink.chunks.length, 3);
  assert.deepEqual(h.closes, []);
  assert.equal(h.transport.stats().framesWritten, 3);
});

test("a frame cancelled, closed or failed while its stall timer is being set is never written", async () => {
  for (const position of ["initial", "dequeued"] as const) {
    for (const act of ["abort", "close", "throw"] as const) {
      const name = `${position} ${act}`;
      const h = await started();
      const controller = new AbortController();
      const set = h.clock.set.bind(h.clock);
      let armed = false;
      let hooks = 0;
      // Host code runs inside the scheduler: exactly once, while the stall timer of the target frame is being set.
      h.clock.set = (fn, ms) => {
        if (!armed || ms !== STDIO_LIMITS.stallMs) return set(fn, ms);
        armed = false;
        hooks++;
        if (act === "abort") controller.abort("call_ended");
        else if (act === "close") void h.transport.close();
        else throw new Error("MARKER /home/secret/path");
        return set(fn, ms);
      };
      const first = position === "dequeued" ? track(h.transport.send(reply(0))) : undefined;
      const before = h.sink.chunks.length;
      armed = position === "initial";
      const target = track(h.transport.send(reply(1), { signal: controller.signal }));
      if (position === "dequeued") {
        assert.equal(h.transport.stats().queuedFrames, 1, name);
        armed = true;
        h.sink.complete();
      }
      assert.equal(hooks, 1, name);
      // Checked before any further callback completes: the suppressed frame never reached the sink.
      assert.equal(h.sink.chunks.length, before, name);
      assert.equal(h.clock.size(), 0, name);
      await tick();
      const expected = act === "abort" ? "resolved" : act === "close" ? "closed" : "output_error";
      assert.equal(target.state, expected, name);
      assert.equal(target.settlements, 1, name);
      if (first !== undefined) assert.deepEqual([first.state, first.settlements], ["resolved", 1], name);
      assert.deepEqual(h.closes, act === "abort" ? [] : [expected], name);
      assert.deepEqual(h.errors, act === "throw" ? ["output_error"] : [], name);
      const stats = h.transport.stats();
      assert.deepEqual([stats.queuedFrames, stats.queuedBytes, stats.activeBytes], [0, 0, 0], name);
      assert.equal(stats.framesDropped, act === "abort" ? 1 : 0, name);
      assert.equal(stats.framesWritten, position === "dequeued" ? 1 : 0, name);
      assert.equal(JSON.stringify([h.errors, h.closes, h.diagnostics]).includes("MARKER"), false, name);
      if (act === "abort") {
        // The connection is intact and the next frame is written as usual.
        const next = track(h.transport.send(reply(2)));
        assert.equal(h.sink.chunks.length, before + 1, name);
        assert.equal(h.clock.size(), 1, name);
        h.sink.complete();
        await tick();
        assert.equal(next.state, "resolved", name);
        assert.deepEqual(h.sink.lines().map((l) => (JSON.parse(l) as { id: number }).id), position === "dequeued" ? [0, 2] : [2], name);
      } else {
        // No callback is owed for a frame that was not handed over: nothing stays on the streams.
        assert.equal(h.listeners(), 0, name);
      }
      assert.equal(h.clock.size(), 0, name);
      h.clock.advance(10 * STDIO_LIMITS.stallMs);
      await tick();
      assert.equal(h.sink.chunks.length, before + (act === "abort" ? 1 : 0), name);
      assert.equal(target.settlements, 1, name);
    }
  }
});

test("a send whose serialization closes the connection or aborts its signal settles at once and holds nothing", async () => {
  const h = await started();
  const closing = track(h.transport.send({ toJSON() { void h.transport.close(); return { id: 5 }; } }));
  await h.transport.close();
  await tick();
  assert.deepEqual([closing.state, closing.settlements], ["closed", 1]);
  const closed = h.transport.stats();
  assert.deepEqual([closed.queuedFrames, closed.queuedBytes, closed.activeBytes], [0, 0, 0]);
  assert.deepEqual(h.sink.chunks, []);
  assert.deepEqual(h.closes, ["closed"]);
  assert.equal(h.listeners() + h.clock.size(), 0);

  // The signal aborts during serialization, behind a write that is still held: the frame is withheld, not queued.
  const a = await started();
  const held = track(a.transport.send(reply(1)));
  const signal = new FakeSignal();
  const withheld = track(a.transport.send({ toJSON() { signal.abort(); return { id: 6 }; } }, { signal: signal.signal() }));
  // The signal aborts while the listener is being attached, so no event will ever fire for it.
  class RacingSignal extends FakeSignal {
    addEventListener(type: string, listener: () => void): void { super.addEventListener(type, listener); this.aborted = true; }
  }
  const racing = new RacingSignal();
  const raced = track(a.transport.send(reply(7), { signal: racing.signal() }));
  await tick();
  assert.deepEqual(states([held, withheld, raced]), ["pending", "resolved", "resolved"]);
  assert.deepEqual([signal.added, signal.live(), racing.live(), racing.added - racing.removed], [0, 0, 0, 0]);
  const stats = a.transport.stats();
  assert.deepEqual([stats.queuedFrames, stats.queuedBytes, stats.framesDropped], [0, 0, 2]);
  a.sink.complete();
  await tick();
  assert.equal(a.sink.chunks.length, 1);
  await a.transport.close();
  await tick();
  assert.deepEqual(states([held, withheld, raced]), ["resolved", "resolved", "resolved"]);
  assert.ok([held, withheld, raced].every((s) => s.settlements === 1));
  assert.deepEqual(a.closes, ["closed"]);
});

const listenerTotal = (stream: EventEmitter): number => stream.eventNames().reduce((n, e) => n + stream.listenerCount(e), 0);

test("real streams: a frame queued when the connection ends is not released by the source's pause event", async () => {
  for (const serializing of [true, false]) {
    const name = serializing ? "close during serialization" : "close";
    const clock = fakeScheduler();
    const source = new PassThrough();
    const written: string[] = [];
    const held: ((error?: Error | null) => void)[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) { written.push(chunk.toString("utf8")); held.push(callback); },
    });
    const before = [listenerTotal(source), listenerTotal(sink)];
    const closes: string[] = [];
    const transport = createStdioTransport({ source, sink, isStrictJsonText, scheduler: clock });
    transport.onmessage = () => {};
    transport.onclose = (reason) => { closes.push(reason); };
    await transport.start();
    const sends = [track(transport.send({ id: 1 })), track(transport.send({ id: 2 }))];
    let pauses = 0;
    // The held write completes synchronously inside the shutdown: before it, that released the next frame.
    source.once("pause", () => { pauses++; held.shift()?.(); });
    if (serializing) sends.push(track(transport.send({ toJSON() { void transport.close(); return { id: 5 }; } })));
    else void transport.close();
    assert.equal(pauses, 1, name);
    assert.deepEqual(written, ['{"id":1}\n'], name);
    await transport.close();
    for (let i = 0; i < 3; i++) await tick();
    assert.deepEqual(written, ['{"id":1}\n'], name);
    assert.deepEqual(states(sends), sends.map(() => "closed"), name);
    assert.ok(sends.every((s) => s.settlements === 1), name);
    assert.deepEqual(closes, ["closed"], name);
    const stats = transport.stats();
    assert.deepEqual([stats.queuedFrames, stats.queuedBytes, stats.activeBytes], [0, 0, 0], name);
    assert.deepEqual([listenerTotal(source), listenerTotal(sink)], before, name);
    assert.equal(clock.size(), 0, name);
  }
});

test("real streams: a send started from the source's pause event during shutdown reaches no peer", async () => {
  const endings: [string, (source: PassThrough, transport: StdioTransport) => void][] = [
    ["closed", (_source, transport) => { void transport.close(); }],
    ["input_end", (source) => { source.end(); }],
    ["input_error", (source) => { source.destroy(new Error("MARKER")); }],
  ];
  for (const [reason, end] of endings) {
    const clock = fakeScheduler();
    const source = new PassThrough();
    const sink = new PassThrough();
    const before = listenerTotal(sink);
    const closes: string[] = [];
    const transport = createStdioTransport({ source, sink, isStrictJsonText, scheduler: clock });
    transport.onmessage = () => {};
    transport.onclose = (r) => { closes.push(r); };
    await transport.start();
    const inner: Tracked[] = [];
    source.once("pause", () => { inner.push(track(transport.send({ id: 3 }))); });
    end(source, transport);
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(inner.length, 1, reason);
    // What the peer can read, not only what the promise said.
    assert.equal(sink.read(), null, reason);
    assert.equal(sink.writableLength + sink.readableLength, 0, reason);
    assert.deepEqual([inner[0]?.state, inner[0]?.settlements], ["closed", 1], reason);
    assert.deepEqual(closes, [reason], reason);
    assert.equal(transport.stats().framesWritten, 0, reason);
    assert.equal(listenerTotal(sink), before, reason);
    assert.equal(clock.size(), 0, reason);
  }
});

test("host code reentered by any cleanup step can neither write a frame nor deliver a message", async () => {
  for (const step of ["source.off", "source.pause", "scheduler.clear", "sink.off", "signal.removeEventListener"]) {
    const h = await started();
    let delivered = 0;
    h.transport.onmessage = () => { delivered++; };
    const signal = new FakeSignal();
    const sends = [track(h.transport.send(reply(1))), track(h.transport.send(reply(2), { signal: signal.signal() }))];
    const owners: Record<string, object> = { source: h.source, scheduler: h.clock, sink: h.sink, signal };
    const [owner, method] = step.split(".") as [string, string];
    const target = owners[owner] as object;
    const original = Reflect.get(target, method) as (...args: unknown[]) => unknown;
    let entered = 0;
    Reflect.set(target, method, (...args: unknown[]): unknown => {
      if (entered++ === 0) {
        // Everything a host could do to move either half: input, completion, drain, a new send, another close.
        h.source.feed('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
        h.sink.held.shift()?.(null);
        h.sink.emit("drain");
        sends.push(track(h.transport.send(reply(3))));
        void h.transport.close();
      }
      return original.apply(target, args);
    });
    await h.transport.close();
    await tick();
    assert.ok(entered > 0, step);
    assert.equal(h.sink.chunks.length, 1, step);
    assert.equal(delivered, 0, step);
    assert.deepEqual(states(sends), ["closed", "closed", "closed"], step);
    assert.ok(sends.every((s) => s.settlements === 1), step);
    assert.deepEqual(h.closes, ["closed"], step);
    const stats = h.transport.stats();
    assert.deepEqual([stats.queuedFrames, stats.queuedBytes, stats.activeBytes, stats.heldInputBytes], [0, 0, 0, 0], step);
    assert.equal(signal.live(), 0, step);
    assert.equal(h.listeners() + h.clock.size(), 0, step);
  }
});

test("a sink whose write lookup cancels, closes or throws gets no frame", async () => {
  for (const act of ["abort", "close", "throw"] as const) {
    const h = await started();
    const controller = new AbortController();
    const write = h.sink.write;
    let armed = true;
    Object.defineProperty(h.sink, "write", {
      configurable: true,
      get() {
        if (armed) {
          armed = false;
          if (act === "abort") controller.abort("call_ended");
          else if (act === "close") void h.transport.close();
          else throw new Error("MARKER /home/secret/path");
        }
        return write;
      },
    });
    const target = track(h.transport.send(reply(1), { signal: controller.signal }));
    assert.equal(armed, false, act);
    assert.equal(h.sink.chunks.length, 0, act);
    await tick();
    const expected = act === "abort" ? "resolved" : act === "close" ? "closed" : "output_error";
    assert.deepEqual([target.state, target.settlements], [expected, 1], act);
    assert.equal(h.transport.stats().framesDropped, act === "abort" ? 1 : 0, act);
    assert.equal(h.transport.stats().activeBytes, 0, act);
    assert.equal(h.clock.size(), 0, act);
    assert.deepEqual(h.closes, act === "abort" ? [] : [expected], act);
    assert.equal(JSON.stringify([h.errors, h.closes, h.diagnostics]).includes("MARKER"), false, act);
    if (act === "abort") {
      // The connection is intact, and the method still runs on its sink.
      const next = track(h.transport.send(reply(2)));
      h.sink.complete();
      await tick();
      assert.equal(next.state, "resolved", act);
      assert.deepEqual(h.sink.lines().map((l) => (JSON.parse(l) as { id: number }).id), [2], act);
    } else {
      // No callback is owed for a method that was never entered: nothing stays on the streams.
      assert.equal(h.listeners(), 0, act);
    }
  }
});

// Compile-time contract: the host's streams satisfy the structural interfaces. Never called.
function hostStreamsFit(): [ByteSource, ByteSink, ByteSource, ByteSink] {
  return [process.stdin, process.stdout, new PassThrough(), new PassThrough()];
}
void hostStreamsFit;

test("real host streams: slow consumer, backpressure, ordered output and full release", async () => {
  const source = new PassThrough();
  const sink = new PassThrough({ highWaterMark: 1024 });
  const out: Buffer[] = [];
  const consumer = (async () => {
    for await (const chunk of sink) { out.push(chunk as Buffer); await tick(); if (out.length > 5000) break; }
  })();
  const count = (): number[] => [source, sink].map((s) => s.eventNames().map((e) => s.listenerCount(e)).reduce((a, b) => a + b, 0));
  const before = count();
  const closes: string[] = [];
  const received: number[] = [];
  const transport = createStdioTransport({
    source, sink, isStrictJsonText,
    scheduler: { now: () => performance.now(), set: (fn, ms) => setTimeout(fn, ms), clear: (t) => { clearTimeout(t as NodeJS.Timeout); } },
  });
  transport.onmessage = (_message, info) => { received.push(info.id as number); };
  transport.onclose = (reason) => { closes.push(reason); };
  await transport.start();
  assert.equal((count()[0] as number) - (before[0] as number), 4);
  assert.equal((count()[1] as number) - (before[1] as number), 3);
  const sent = Array.from({ length: 300 }, (_, i) => reply(i, "é".repeat(700)));
  for (let i = 0; i < 300; i += 100) {
    const batch = sent.slice(i, i + 100).map((m) => transport.send(m));
    source.write(`{"jsonrpc":"2.0","id":${String(i)},"method":"ping"}\n`);
    await Promise.all(batch);
  }
  const stats = transport.stats();
  assert.equal(stats.framesWritten, 300);
  assert.equal(stats.peakQueuedFrames, 99);
  assert.ok(stats.peakQueuedBytes <= STDIO_LIMITS.maxQueuedBytes);
  assert.deepEqual(received, [0, 100, 200]);
  source.end();
  await tick();
  await tick();
  assert.deepEqual(closes, ["input_end"]);
  assert.deepEqual(count(), before);
  sink.end();
  await consumer;
  const lines = Buffer.concat(out).toString("utf8").split("\n");
  assert.equal(lines.pop(), "");
  assert.deepEqual(lines.map((l) => JSON.parse(l) as object), sent);
});

test("nothing reaches the host's stdout, stderr or console on any path", () => {
  const touched: string[] = [];
  const targets: [object, string][] = [
    [process.stdout, "write"], [process.stderr, "write"],
    ...["log", "info", "warn", "error", "debug", "trace"].map((n): [object, string] => [console, n]),
  ];
  const saved = targets.map(([o, name]) => Object.getOwnPropertyDescriptor(o, name));
  try {
    for (const [o, name] of targets) {
      Object.defineProperty(o, name, { configurable: true, writable: true, value: () => { touched.push(name); return true; } });
    }
    for (const end of ["close", "input_end", "input_error", "output_error", "stall", "backlog", "throwing handlers"]) {
      const clock = fakeScheduler();
      const source = new FakeSource();
      const sink = new FakeSink();
      const transport = createStdioTransport({ source, sink, isStrictJsonText, scheduler: clock });
      transport.onmessage = () => { if (end === "throwing handlers") throw new Error("MARKER"); };
      transport.onerror = () => { throw new Error("MARKER"); };
      transport.onclose = () => { throw new Error("MARKER"); };
      void transport.start();
      source.feed('{"jsonrpc":"2.0","id":1,"method":"ping"}\n{bad MARKER\n');
      transport.send(reply(1)).catch(() => {});
      transport.send({ n: 1n }).catch(() => {});
      if (end === "close") void transport.close();
      else if (end === "input_end") source.emit("end");
      else if (end === "input_error") source.emit("error", new Error("MARKER"));
      else if (end === "output_error") sink.emit("error", new Error("MARKER"));
      else if (end === "stall") clock.advance(STDIO_LIMITS.stallMs);
      else if (end === "backlog") for (let i = 0; i < 200; i++) transport.send(reply(i)).catch(() => {});
      void transport.close();
    }
  } finally {
    targets.forEach(([o, name], i) => {
      const d = saved[i];
      if (d === undefined) Reflect.deleteProperty(o, name);
      else Object.defineProperty(o, name, d);
    });
  }
  assert.deepEqual(touched, []);
});
