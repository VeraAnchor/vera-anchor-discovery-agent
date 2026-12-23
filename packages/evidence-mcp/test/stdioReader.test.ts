// Inbound half of the stdio transport: framing, guard integration, bounded intake and fairness. Offline, synthetic
// streams and a manual scheduler. Every refusal has an accepted neighbor.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { isStrictJsonText } from "../../evidence-client/src/index.ts";
import { LIMITS } from "../src/schemas.ts";
import { createStdioTransport, STDIO_LIMITS } from "../src/stdio.ts";
import type { InboundInfo, StdioTransport } from "../src/stdio.ts";

const PARSE = '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}';
const INVALID = '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}}';

function fakeScheduler() {
  let time = 0;
  let seq = 0;
  const timers = new Map<number, { fn: () => void; at: number }>();
  return {
    now: (): number => time,
    set(fn: () => void, ms: number): unknown { const id = ++seq; timers.set(id, { fn, at: time + ms }); return id; },
    clear(id: unknown): void { timers.delete(id as number); },
    // Runs every timer due within the span, in time order, including timers set while running.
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
    // Runs one timer that is due now. False when none is.
    step(): boolean {
      for (const [id, t] of timers) {
        if (t.at <= time) { timers.delete(id); t.fn(); return true; }
      }
      return false;
    },
    size: (): number => timers.size,
  };
}

class FakeSource extends EventEmitter {
  paused = false;
  pauses = 0;
  resumes = 0;
  pause(): this { this.paused = true; this.pauses++; return this; }
  resume(): this { this.paused = false; this.resumes++; return this; }
  feed(data: string | Uint8Array): void { this.emit("data", typeof data === "string" ? Buffer.from(data, "utf8") : data); }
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
  lines(): string[] {
    const text = Buffer.concat(this.chunks).toString("utf8");
    assert.ok(text === "" || text.endsWith("\n"));
    return text === "" ? [] : text.slice(0, -1).split("\n");
  }
  // Completes the oldest held write and reports drain, as a sink does once its buffer empties.
  release(): boolean {
    const callback = this.held.shift();
    if (callback === undefined) return false;
    callback(null);
    this.emit("drain");
    return true;
  }
}

interface Delivered { message: object; info: InboundInfo }

function harness() {
  const clock = fakeScheduler();
  const source = new FakeSource();
  const sink = new FakeSink();
  const messages: Delivered[] = [];
  const log: string[] = [];
  const errors: string[] = [];
  const closes: string[] = [];
  const diagnostics: string[] = [];
  const transport: StdioTransport = createStdioTransport({
    source, sink, isStrictJsonText, scheduler: clock, diagnostic: (code) => { diagnostics.push(code); },
  });
  transport.onmessage = (message, info) => {
    messages.push({ message, info });
    log.push(`in ${typeof info.id}:${String(info.id)} ${JSON.stringify(message)}`);
  };
  transport.onerror = (code) => { errors.push(code); };
  transport.onclose = (reason) => { closes.push(reason); };
  const write = sink.write.bind(sink);
  sink.write = (chunk, callback) => { log.push(`out ${Buffer.from(chunk).toString("utf8")}`); return write(chunk, callback); };
  return { clock, source, sink, messages, log, errors, closes, diagnostics, transport };
}

async function started() {
  const h = harness();
  await h.transport.start();
  return h;
}

const frame = (value: unknown): string => `${JSON.stringify(value)}\n`;
const request = (id: unknown, method = "ping"): string => frame({ jsonrpc: "2.0", id, method });
const ids = (h: { messages: Delivered[] }): unknown[] => h.messages.map((m) => m.info.id);

// A request line of exactly `bytes` UTF-8 bytes, without its LF.
function lineOf(bytes: number): string {
  const head = '{"jsonrpc":"2.0","id":7,"method":"ping","params":{"pad":"';
  const tail = '"}}';
  return head + "a".repeat(bytes - head.length - tail.length) + tail;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("one-byte chunks deliver each message once, in order, with typed identity", async () => {
  const h = await started();
  const input = Buffer.from(request(1) + request("1") + frame({ jsonrpc: "2.0", method: "notifications/initialized" }) + request(2, "tools/list"));
  for (const byte of input) h.source.feed(Uint8Array.of(byte));
  assert.deepEqual(ids(h), [1, "1", undefined, 2]);
  assert.deepEqual(h.messages.map((m) => typeof m.info.id), ["number", "string", "undefined", "number"]);
  assert.deepEqual(h.messages[3]?.message, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(h.sink.lines(), []);
  assert.equal(h.transport.stats().bufferedLineBytes, 0);
});

test("several frames in one chunk, empty lines and CRLF follow the contracted rules", async () => {
  const h = await started();
  h.source.feed(`${request(1)}\n\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\r\n${request(3)}\r\n${request(4)}`);
  // A CR before the LF belongs to the frame and is JSON white space. A line holding only a CR is not an empty line.
  assert.deepEqual(ids(h), [1, 2, 3, 4]);
  assert.deepEqual(h.sink.lines(), [PARSE]);
  assert.deepEqual(h.log.map((l) => l.slice(0, 3)), ["in ", "in ", "in ", "out", "in "]);
});

test("random partitions under fixed seeds give the same events as one chunk", async () => {
  const corpus = Buffer.concat([
    Buffer.from(request(1) + frame({ jsonrpc: "2.0", id: "é€😀", method: "ping", params: { text: "naïve — 証拠 😀" } })),
    Buffer.from("\n{not json}\n" + '{"a":1,"a":2}\n' + "[1,2]\n" + '"text"\n'),
    Buffer.from(`${lineOf(LIMITS.inboundBytes + 1)}\n`),
    Buffer.of(0x7b, 0xff, 0x7d, 0x0a),
    Buffer.from(frame({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })),
    Buffer.from('{"jsonrpc":"2.0","id":9007199254740993,"method":"ping"}\n' + request("last") + '{"partial":'),
  ]);
  const whole = await started();
  whole.source.feed(corpus);
  assert.equal(whole.messages.length, 4);
  assert.deepEqual(whole.sink.lines(), [PARSE, PARSE, INVALID, INVALID, INVALID, PARSE, INVALID]);
  for (let seed = 1; seed <= 40; seed++) {
    const random = mulberry32(seed);
    const h = await started();
    for (let at = 0; at < corpus.length;) {
      const size = 1 + Math.floor(random() * (seed % 2 === 0 ? 7 : 4000));
      h.source.feed(corpus.subarray(at, at + size));
      at += size;
    }
    assert.deepEqual(h.log, whole.log, `seed ${String(seed)}`);
    assert.equal(h.transport.stats().bufferedLineBytes, whole.transport.stats().bufferedLineBytes);
  }
});

test("multibyte characters split at every byte position decode exactly", async () => {
  const value = { jsonrpc: "2.0", id: "é€😀", method: "ping", params: { q: "ü\u00a0— 証拠 😀\ud83d\ude00" } };
  const bytes = Buffer.from(frame(value));
  for (let split = 1; split < bytes.length; split++) {
    const h = await started();
    h.source.feed(bytes.subarray(0, split));
    h.source.feed(bytes.subarray(split));
    assert.deepEqual(h.messages.map((m) => m.message), [value], `split ${String(split)}`);
    assert.deepEqual(h.sink.lines(), []);
  }
});

test("malformed and incomplete UTF-8 is refused as a parse error and never repaired", async () => {
  const cases: [string, number[]][] = [
    ["lone continuation", [0x22, 0x80, 0x22]],
    ["invalid byte", [0x22, 0xff, 0x22]],
    ["truncated two-byte", [0x22, 0xc3, 0x22]],
    ["truncated four-byte at line end", [0x22, 0xf0, 0x9f, 0x98]],
    ["overlong slash", [0x22, 0xc0, 0xaf, 0x22]],
    ["encoded surrogate", [0x22, 0xed, 0xa0, 0x80, 0x22]],
    ["byte order mark", [0xef, 0xbb, 0xbf, 0x7b, 0x7d]],
  ];
  for (const [name, body] of cases) {
    const h = await started();
    h.source.feed(Buffer.concat([Buffer.from(request(1)), Buffer.from(body), Buffer.of(0x0a), Buffer.from(request(2))]));
    assert.deepEqual(ids(h), [1, 2], name);
    assert.deepEqual(h.sink.lines(), [PARSE], name);
    assert.deepEqual(h.closes, [], name);
  }
});

test("the inbound bound is inclusive, excludes the LF and counts a CR", async () => {
  const h = await started();
  const exact = lineOf(LIMITS.inboundBytes);
  assert.equal(Buffer.byteLength(exact), 16384);
  h.source.feed(`${exact}\n`);
  assert.equal(h.messages.length, 1);
  h.source.feed(`${lineOf(LIMITS.inboundBytes + 1)}\n`);
  assert.equal(h.messages.length, 1);
  assert.deepEqual(h.sink.lines(), [INVALID]);
  h.source.feed(`${lineOf(LIMITS.inboundBytes - 1)}\r\n`);
  assert.equal(h.messages.length, 2);
  h.source.feed(`${exact}\r\n`);
  h.clock.advance(0);
  assert.equal(h.messages.length, 2);
  assert.deepEqual(h.sink.lines(), [INVALID, INVALID]);
  // In step again after each refusal.
  h.source.feed(request("after"));
  assert.equal(h.messages[2]?.info.id, "after");
});

test("an oversized line without an end is refused once and never stored beyond the bound", async () => {
  const h = await started();
  const block = Buffer.alloc(65536, 0x61);
  for (let i = 0; i < 64; i++) {
    h.source.feed(block);
    h.clock.advance(0);
    assert.ok(h.transport.stats().bufferedLineBytes <= LIMITS.inboundBytes);
    assert.equal(h.transport.stats().heldInputBytes, 0);
  }
  assert.deepEqual(h.sink.lines(), [INVALID]);
  assert.equal(h.transport.stats().bytesRead, 64 * 65536);
  h.source.feed(`still the same line\n${request(1)}`);
  h.clock.advance(0);
  assert.deepEqual(h.sink.lines(), [INVALID]);
  assert.deepEqual(ids(h), [1]);
  assert.deepEqual(h.closes, []);
});

test("malformed JSON, duplicate keys, depth and non-objects map to the fixed errors", async () => {
  const cases: [string, string][] = [
    ["{", PARSE], ['{"a":1,}', PARSE], ["{'a':1}", PARSE], ["nul", PARSE], ['{"a":01}', PARSE],
    ['{"id":1,"id":2}', PARSE], ['{"params":{"a":1,"a":2}}', PARSE], ['{"a":1,"\\u0061":2}', PARSE],
    ['{"params":{"arguments":{"q":"x","\\u0071":"y"}}}', PARSE],
    [`${"[".repeat(65)}${"]".repeat(65)}`, PARSE],
    ["[]", INVALID], ['[{"jsonrpc":"2.0","id":1,"method":"ping"}]', INVALID], ["1", INVALID], ['"x"', INVALID], ["null", INVALID],
  ];
  for (const [line, expected] of cases) {
    const h = await started();
    h.source.feed(`${line}\n${request(1)}`);
    assert.deepEqual(h.sink.lines(), [expected], line);
    assert.deepEqual(ids(h), [1], line);
  }
  const deep = await started();
  deep.source.feed(`{"a":${"[".repeat(63)}${"]".repeat(63)}}\n`);
  assert.equal(deep.messages.length, 1);
  assert.deepEqual(deep.sink.lines(), []);
});

test("unsafe numeric IDs and cancellation targets are refused before any conversion can hide them", async () => {
  const h = await started();
  for (const id of ["9007199254740993", "1.5", "1e400", "-0.1", "true", "null", "{}", "[1]"]) {
    h.source.feed(`{"jsonrpc":"2.0","id":${id},"method":"ping"}\n`);
  }
  assert.equal(h.messages.length, 0);
  assert.deepEqual(h.sink.lines(), new Array(8).fill(INVALID));
  h.source.feed('{"jsonrpc":"2.0","id":1.0,"method":"ping"}\n{"jsonrpc":"2.0","id":9007199254740991,"method":"ping"}\n');
  assert.deepEqual(ids(h), [1, 9007199254740991]);

  const c = await started();
  const cancel = (target: string): string => `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":${target}}}\n`;
  c.source.feed(cancel("5") + cancel('"5"') + cancel("9007199254740993") + cancel("1.5") + cancel("null"));
  c.source.feed('{"jsonrpc":"2.0","method":"notifications/cancelled"}\n');
  // A notification with an unusable target is dropped in silence: it reaches nothing.
  assert.deepEqual(c.messages.map((m) => m.info.cancels), [5, "5"]);
  assert.deepEqual(c.messages.map((m) => m.info.id), [undefined, undefined]);
  assert.deepEqual(c.sink.lines(), []);
  // The request form names an unusable target and is refused like any unusable ID.
  c.source.feed('{"jsonrpc":"2.0","id":3,"method":"notifications/cancelled","params":{"requestId":1.5}}\n');
  assert.deepEqual(c.sink.lines(), [INVALID]);
  // A limit token that conversion rounded is reported to the adapter, not decided here.
  c.source.feed('{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"x","arguments":{"limit":2.0000000000000000001}}}\n');
  c.source.feed('{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"x","arguments":{"limit":2}}}\n');
  assert.deepEqual(c.messages.slice(2).map((m) => m.info.limitInexact), [true, false]);
});

test("an incomplete final frame is discarded at end of input without a reply", async () => {
  const h = await started();
  h.source.feed(`${request(1)}{"jsonrpc":"2.0","id":2,"meth`);
  assert.equal(h.transport.stats().bufferedLineBytes, Buffer.byteLength('{"jsonrpc":"2.0","id":2,"meth'));
  h.source.emit("end");
  assert.deepEqual(ids(h), [1]);
  assert.deepEqual(h.sink.lines(), []);
  assert.deepEqual(h.closes, ["input_end"]);
  assert.deepEqual(h.errors, []);
  assert.deepEqual(h.diagnostics, []);
  assert.equal(h.transport.stats().bufferedLineBytes, 0);
});

test("a large chunk is worked off in bounded turns and keeps its original arrival time", async () => {
  const h = await started();
  const note = frame({ jsonrpc: "2.0", method: "notifications/progress" });
  h.clock.advance(1234.5);
  h.source.feed(note.repeat(200));
  assert.equal(h.messages.length, STDIO_LIMITS.turnFrames);
  assert.equal(h.source.paused, true);
  assert.equal(h.clock.size(), 1);
  h.clock.advance(5);
  assert.equal(h.messages.length, 200);
  assert.equal(h.source.paused, false);
  assert.equal(h.clock.size(), 0);
  assert.ok(h.messages.every((m) => m.info.receivedAt === 1234.5));
  assert.equal(h.transport.stats().peakHeldInputBytes, note.length * 200);
  assert.equal(h.transport.stats().heldInputBytes, 0);

  // Bytes per turn are bounded too: one megabyte without a line end takes sixteen turns.
  const b = await started();
  b.source.feed(Buffer.alloc(1048576, 0x61));
  let turns = 1;
  while (turns <= 64 && b.clock.step()) turns++;
  assert.equal(b.transport.stats().heldInputBytes, 0);
  assert.ok(turns >= 16 && turns <= 17, String(turns));
  assert.deepEqual(b.sink.lines(), [INVALID]);
});

test("a consumed chunk is not retained, whatever its size", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  const h = await started();
  const refs: WeakRef<Uint8Array>[] = [];
  const control = Buffer.alloc(1024, 0x20);
  refs.push(new WeakRef(control));
  (() => {
    // A frame at the very end of an 8 MiB chunk: a retained view of the last line would pin all of it.
    const big = Buffer.alloc(8388608, 0x0a);
    big.set(Buffer.from(request("tail")), big.length - request("tail").length);
    refs.push(new WeakRef(big));
    h.source.feed(big);
    h.clock.advance(0);
    const partial = Buffer.alloc(4194304, 0x61);
    refs.push(new WeakRef(partial));
    h.source.feed(partial);
  })();
  h.clock.advance(0);
  assert.equal(h.clock.size(), 0);
  assert.deepEqual(ids(h), ["tail"]);
  assert.equal(h.transport.stats().heldInputBytes, 0);
  for (let i = 0; i < 10; i++) { await new Promise((resolve) => { setImmediate(resolve); }); gc(); }
  assert.equal(refs[0]?.deref(), control);
  assert.equal(refs[1]?.deref(), undefined);
  assert.equal(refs[2]?.deref(), undefined);
  // The transport itself is still live and in step.
  h.source.feed(`\n${request("next")}`);
  h.clock.advance(0);
  assert.deepEqual(ids(h), ["tail", "next"]);
});

test("input that keeps arriving after a pause is bounded, then ends the connection", async () => {
  const h = await started();
  h.sink.mode = "hold";
  h.sink.accept = false;
  const pending = h.transport.send({ jsonrpc: "2.0", id: 1, result: {} });
  const settled = pending.then(() => "resolved", (e: { code?: string }) => e.code);
  assert.equal(h.source.paused, true);
  const block = Buffer.alloc(65536, 0x61);
  for (let i = 0; i < 4; i++) h.source.feed(block);
  assert.deepEqual(h.closes, []);
  h.source.feed(Uint8Array.of(0x61));
  assert.deepEqual(h.closes, ["input_overrun"]);
  assert.deepEqual(h.errors, ["input_overrun"]);
  assert.deepEqual(h.diagnostics, ["input_overrun"]);
  assert.equal(await settled, "input_overrun");
  assert.equal(h.transport.stats().heldInputBytes, 0);
});

test("a source that delivers text instead of bytes ends the connection", async () => {
  const h = await started();
  h.source.emit("data", request(1));
  assert.deepEqual(h.closes, ["input_not_bytes"]);
  assert.equal(h.messages.length, 0);
  const ok = await started();
  ok.source.feed(new Uint8Array(0));
  ok.source.feed(new Uint8Array(Buffer.from(request(1))));
  assert.deepEqual(ids(ok), [1]);
});

test("blocked output holds back lines that cause output, not notifications already received", async () => {
  const h = await started();
  h.sink.mode = "hold";
  h.sink.accept = false;
  void h.transport.send({ jsonrpc: "2.0", id: 0, result: {} });
  assert.equal(h.source.paused, true);
  const cancel = (id: number): string => frame({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } });
  h.clock.advance(100);
  h.source.feed(cancel(1) + cancel(2) + request(10) + cancel(3) + "{bad\n" + request(11));
  // Both cancellations ahead of the first answerable line pass at once. Order is never broken to reach the third.
  assert.deepEqual(h.messages.map((m) => m.info.cancels), [1, 2]);
  h.clock.advance(5000);
  assert.equal(h.messages.length, 2);
  assert.equal(h.source.paused, true);
  assert.ok(h.sink.release());
  assert.deepEqual(h.messages.map((m) => m.info.id ?? `c${String(m.info.cancels)}`), ["c1", "c2", 10, "c3"]);
  // Intake time is the arrival of the chunk, not the moment the line was let through.
  assert.ok(h.messages.every((m) => m.info.receivedAt === 100));
  // The refusal was written and is blocked in turn; the request behind it waits for it.
  assert.equal(h.sink.held.length, 1);
  assert.ok(h.sink.release());
  assert.deepEqual(h.sink.lines().slice(1), [PARSE]);
  assert.equal(h.messages[4]?.info.id, 11);
  assert.equal(h.source.paused, false);
  assert.equal(h.source.pauses, h.source.resumes - 1);
});

test("a flood of refused lines against blocked output stays inside every bound and completes", async () => {
  const h = await started();
  h.sink.mode = "hold";
  h.sink.accept = false;
  const lines = 32768;
  h.source.feed("x\n".repeat(lines));
  let rounds = 0;
  for (;;) {
    h.clock.advance(0);
    const stats = h.transport.stats();
    assert.ok(stats.queuedFrames <= STDIO_LIMITS.softQueuedFrames);
    assert.ok(h.sink.held.length <= 1);
    if (!h.sink.release()) break;
    if (++rounds > lines + 8) break;
  }
  const stats = h.transport.stats();
  assert.equal(stats.framesRejected, lines);
  assert.equal(stats.framesWritten, lines);
  assert.equal(stats.peakQueuedFrames, 0);
  assert.equal(stats.heldInputBytes, 0);
  assert.equal(h.sink.lines().length, lines);
  assert.deepEqual(h.closes, []);
  assert.deepEqual(h.diagnostics, []);
  assert.equal(h.source.paused, false);
});

test("an owed yield holds the reader through sends, write callbacks, drains and late input", async () => {
  const h = await started();
  h.sink.mode = "hold";
  h.source.feed(Array.from({ length: 200 }, (_, i) => request(i)).join(""));
  assert.equal(h.messages.length, STDIO_LIMITS.turnFrames);
  assert.equal(h.clock.size(), 1);
  // Output activity from outside the reader, with the same yield still pending: a send, its callback and a drain.
  const sent = h.transport.send({ jsonrpc: "2.0", id: "x", result: {} });
  assert.equal(h.messages.length, 64);
  assert.ok(h.sink.release());
  await sent;
  assert.equal(h.messages.length, 64);
  // Input that still arrives is held, with its own arrival time.
  h.clock.now = (): number => 500;
  for (const byte of Buffer.from(request("late"))) h.source.feed(Uint8Array.of(byte));
  assert.equal(h.messages.length, 64);
  assert.equal(h.clock.size(), 1);
  assert.equal(h.source.paused, true);
  const seen = [h.messages.length];
  while (h.clock.step()) seen.push(h.messages.length);
  assert.deepEqual(seen, [64, 128, 192, 201]);
  assert.deepEqual(ids(h), [...Array.from({ length: 200 }, (_, i) => i), "late"]);
  assert.deepEqual(h.messages.map((m) => m.info.receivedAt), [...new Array<number>(200).fill(0), 500]);
  assert.equal(h.source.paused, false);
  assert.equal(h.transport.stats().heldInputBytes, 0);
  assert.equal(h.clock.size(), 0);

  // The byte budget is shared in the same way: three chunks in one turn are not three budgets.
  const b = await started();
  const blank = Buffer.alloc(40000, 0x0a);
  for (let i = 0; i < 3; i++) b.source.feed(blank);
  assert.equal(b.transport.stats().heldInputBytes, 3 * 40000 - STDIO_LIMITS.turnBytes);
  assert.equal(b.clock.size(), 1);
  assert.ok(b.clock.step());
  assert.equal(b.transport.stats().heldInputBytes, 0);
  assert.equal(b.clock.size(), 0);
  assert.deepEqual(b.closes, []);
});

test("real streams: write completions cannot carry the reader past its turn budget", async () => {
  for (const kind of ["replies", "refusals"] as const) {
    const source = new PassThrough();
    const sink = new Writable({ write(_chunk, _encoding, done): void { done(); } });
    const wakes: number[] = [];
    const progress = (): number => { const s = transport.stats(); return s.framesDelivered + s.framesRejected; };
    const transport: StdioTransport = createStdioTransport({
      source, sink, isStrictJsonText,
      scheduler: {
        now: () => performance.now(),
        // Each zero-delay timer is a reader turn: record how far the reader got before it.
        set: (fn, ms) => setTimeout(() => { if (ms === 0) wakes.push(progress()); fn(); }, ms),
        clear: (timer) => { clearTimeout(timer as NodeJS.Timeout); },
      },
    });
    transport.onmessage = (_message, info) => { transport.send({ jsonrpc: "2.0", id: info.id, result: {} }).catch(() => {}); };
    await transport.start();
    const total = 2000;
    source.write(kind === "replies" ? Array.from({ length: total }, (_, i) => request(i)).join("") : "x\n".repeat(total));
    const done = (): boolean => progress() === total && transport.stats().framesWritten === total;
    for (let i = 0; i < 5000 && !done(); i++) await new Promise((resolve) => { setTimeout(resolve, 1); });
    assert.ok(done(), kind);
    assert.equal(wakes[0], STDIO_LIMITS.turnFrames, kind);
    assert.ok(wakes.every((n, i) => n - (wakes[i - 1] ?? 0) <= STDIO_LIMITS.turnFrames), kind);
    assert.ok(wakes.length >= Math.ceil(total / STDIO_LIMITS.turnFrames) - 1, kind);
    await transport.close();
  }
});
