// Frame guards over plain bytes. No stream, pipe or process. The strict scan is the committed client's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isStrictJsonText } from "../../evidence-client/src/index.ts";
import * as F from "../src/frames.ts";
import { buildResult, deniedOutcome, UNBOUND } from "../src/project.ts";
import type { ToolResult } from "../src/project.ts";
import { LIMITS, utf8Bytes } from "../src/schemas.ts";

const enc = new TextEncoder();
const bytes = (s: string): Uint8Array => enc.encode(s);
const guard = () => F.createInboundGuard({ isStrictJsonText });
const one = (line: string): F.InboundEvent[] => guard().push(bytes(`${line}\n`));
const PARSE = [{ kind: "reject", code: -32700 }];
const INVALID = [{ kind: "reject", code: -32600 }];
const call = (id: unknown, args: string): string => `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"tools/call","params":{"name":"vera.search_public_evidence","arguments":${args}}}`;
// A valid JSON object line of exactly n bytes.
const sized = (n: number): string => {
  const head = '{"jsonrpc":"2.0","id":1,"method":"ping","pad":"';
  return `${head}${"x".repeat(n - head.length - 2)}"}`;
};

// ---- Fixed RPC errors ----

test("fixed error table: exact ASCII messages within the byte bound", () => {
  assert.equal(JSON.stringify(F.RPC_ERRORS), '{"-32700":"Parse error","-32600":"Invalid request","-32601":"Method not found","-32602":"Invalid params","-32603":"Internal error","-32022":"Unsupported protocol version"}');
  for (const m of Object.values(F.RPC_ERRORS)) {
    assert.ok(/^[\x20-\x7e]+$/.test(m));
    assert.ok(utf8Bytes(m) <= LIMITS.errorMessageBytes);
  }
  assert.equal(Object.isFrozen(F.RPC_ERRORS), true);
});

test("rpcError sends only a fixed message; data is dropped and an unknown code becomes -32603", () => {
  assert.deepEqual(F.rpcError(-32602), { code: -32602, message: "Invalid params" });
  assert.deepEqual(F.rpcError(-32602, ["2026-07-28"]), { code: -32602, message: "Invalid params" });
  for (const bad of [0, -32000, 42, "x", null, undefined, Number.NaN, "-32700", { code: -32700 }]) {
    assert.deepEqual(F.rpcError(bad), { code: -32603, message: "Internal error" });
  }
  assert.equal(Object.isFrozen(F.rpcError(-32603)), true);
});

test("-32022 keeps only revision-shaped supported versions", () => {
  assert.deepEqual(F.rpcError(-32022, ["2026-07-28", "2025-11-25"]), {
    code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28", "2025-11-25"] },
  });
  assert.deepEqual(
    F.rpcError(-32022, ["2026-07-28", "<script>", 7, null, "2025-11-25\n", "/home/x", { v: 1 }]).data,
    { supported: ["2026-07-28"] },
  );
  assert.deepEqual(F.rpcError(-32022), { code: -32022, message: "Unsupported protocol version" });
  assert.equal(F.rpcError(-32022, Array.from({ length: 40 }, () => "2026-07-28")).data?.supported.length, 16);
});

test("rpcErrorMessage builds the whole fixed message with the given ID", () => {
  assert.equal(JSON.stringify(F.rpcErrorMessage(null, -32700)), '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}');
  assert.equal(JSON.stringify(F.rpcErrorMessage("a", -32601)), '{"jsonrpc":"2.0","id":"a","error":{"code":-32601,"message":"Method not found"}}');
  assert.equal(JSON.stringify(F.rpcErrorMessage(7, -32603)), '{"jsonrpc":"2.0","id":7,"error":{"code":-32603,"message":"Internal error"}}');
});

// ---- Number exactness ----

test("number tokens: exact forms pass, rounded forms do not", () => {
  const exact: [string, number][] = [
    ["10", 10], ["10.0", 10], ["1e1", 10], ["1E+1", 10], ["100e-1", 10], ["0", 0], ["-0", -0], ["0.0", 0], ["0.5", 0.5],
    ["9007199254740991", 9007199254740991], ["1e21", 1e21], ["1.5e-7", 1.5e-7], ["-12.50", -12.5],
  ];
  for (const [source, value] of exact) {
    assert.equal(Number(source), value);
    assert.equal(F.isExactNumberToken(source, value), true, source);
  }
  for (const source of [
    "10.000000000000000001", "9.999999999999999999999", "9007199254740993", "1.0000000000000000000000001",
    "0.1000000000000000055511151231257827", "1e999", "-1e999", "1e-999",
  ]) {
    assert.equal(F.isExactNumberToken(source, Number(source)), false, source);
  }
  assert.equal(F.isExactNumberToken("ten", 10), false);
  assert.equal(F.isExactNumberToken("10", 11), false);
});

// ---- Inbound guard ----

test("one line is one message, with its typed ID", () => {
  const [e] = one('{"jsonrpc":"2.0","id":1,"method":"ping"}');
  assert.ok(e?.kind === "message");
  assert.deepEqual(e.message, { jsonrpc: "2.0", id: 1, method: "ping" });
  assert.equal(e.id, 1);
  assert.equal(e.limitInexact, false);
});

test("string and number IDs stay distinct; a notification has none", () => {
  const s = one('{"jsonrpc":"2.0","id":"1","method":"ping"}')[0];
  const n = one('{"jsonrpc":"2.0","id":1,"method":"ping"}')[0];
  const note = one('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}')[0];
  assert.ok(s?.kind === "message" && n?.kind === "message" && note?.kind === "message");
  assert.equal(s.id, "1");
  assert.equal(n.id, 1);
  assert.equal(typeof s.id, "string");
  assert.equal(typeof n.id, "number");
  assert.equal(note.id, undefined);
});

test("lossy, fractional and non-scalar IDs are refused with -32600", () => {
  for (const id of ["9007199254740993", "1.5", "1e400", "10.000000000000000001", "-9007199254740993", "null", "true", "[1]", '{"a":1}']) {
    assert.deepEqual(one(`{"jsonrpc":"2.0","id":${id},"method":"ping"}`), INVALID, id);
  }
  for (const id of ["0", "-1", "9007199254740991", "1.0", "1e3", '""', '"abc"']) {
    assert.equal(one(`{"jsonrpc":"2.0","id":${id},"method":"ping"}`)[0]?.kind, "message", id);
  }
});

test("a fractional limit that conversion rounds to an integer is flagged, an exact one is not", () => {
  const flagged = (limit: string): boolean => {
    const e = one(call(1, `{"type":"dataset","network":"testnet","q":"x","limit":${limit}}`))[0];
    assert.ok(e?.kind === "message");
    return e.limitInexact;
  };
  assert.equal(flagged("10"), false);
  assert.equal(flagged("10.0"), false);
  assert.equal(flagged("1e1"), false);
  assert.equal(flagged("1.5"), false);
  assert.equal(Number("10.000000000000000001"), 10);
  assert.equal(flagged("10.000000000000000001"), true);
  assert.equal(flagged("19.99999999999999999999"), true);
  assert.equal(flagged('"10"'), false);
  // Only params.arguments.limit is reported: the same token elsewhere is not a limit.
  const elsewhere = one('{"jsonrpc":"2.0","id":1,"method":"x","params":{"limit":10.000000000000000001,"arguments":{"q":"x"}}}')[0];
  assert.ok(elsewhere?.kind === "message");
  assert.equal(elsewhere.limitInexact, false);
});

test("split and coalesced frames give the same events", () => {
  const a = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  const b = '{"jsonrpc":"2.0","id":"two","method":"ping"}';
  const whole = guard().push(bytes(`${a}\n${b}\n`));
  assert.equal(whole.length, 2);
  const g = guard();
  const events: F.InboundEvent[] = [];
  for (const byte of bytes(`${a}\n${b}\n`)) events.push(...g.push(Uint8Array.of(byte)));
  assert.deepEqual(events, whole);
  assert.equal(g.buffered(), 0);
});

test("a multi-byte character split across chunks is decoded whole", () => {
  const line = bytes('{"jsonrpc":"2.0","id":1,"method":"ping","q":"é€\u{1F600}"}\n');
  for (let cut = 1; cut < line.length - 1; cut++) {
    const g = guard();
    const events = [...g.push(line.slice(0, cut)), ...g.push(line.slice(cut))];
    assert.equal(events.length, 1);
    assert.ok(events[0]?.kind === "message");
    assert.equal((events[0].message as { q: string }).q, "é€\u{1F600}");
  }
});

test("empty lines are ignored; nothing is emitted before the newline", () => {
  const g = guard();
  assert.deepEqual(g.push(bytes("\n\n\n")), []);
  assert.deepEqual(g.push(bytes('{"jsonrpc":"2.0","id":1,"method":"ping"}')), []);
  assert.equal(g.buffered(), 40);
  assert.equal(g.push(bytes("\n")).length, 1);
  assert.equal(g.buffered(), 0);
});

test("inbound bound: 16,383 and 16,384 bytes pass, 16,385 is refused once", () => {
  for (const n of [16383, 16384]) {
    const line = sized(n);
    assert.equal(bytes(line).length, n);
    const e = one(line);
    assert.equal(e.length, 1);
    assert.equal(e[0]?.kind, "message", String(n));
  }
  const over = sized(16385);
  assert.equal(bytes(over).length, 16385);
  assert.deepEqual(one(over), INVALID);
});

test("a CR before the LF is counted against the bound", () => {
  assert.equal(one(`${sized(16383)}\r`)[0]?.kind, "message");
  assert.deepEqual(one(`${sized(16384)}\r`), INVALID);
});

test("the bound counts UTF-8 bytes, not characters", () => {
  const head = '{"jsonrpc":"2.0","id":1,"method":"ping","pad":"';
  const fit = `${head}${"€".repeat(5000)}${"x".repeat(16384 - head.length - 2 - 15000)}"}`;
  assert.equal(bytes(fit).length, 16384);
  assert.ok(fit.length < 16384);
  assert.equal(one(fit)[0]?.kind, "message");
  assert.deepEqual(one(`${fit.slice(0, -2)}€"}`), INVALID);
});

test("an oversize line is dropped through its newline with one refusal, then the guard is in step again", () => {
  const g = guard();
  const events: F.InboundEvent[] = [];
  const flood = bytes("x".repeat(4096));
  let max = 0;
  for (let i = 0; i < 256; i++) {
    events.push(...g.push(flood));
    max = Math.max(max, g.buffered());
  }
  // One megabyte without a newline: one refusal, and never more than the bound held.
  assert.deepEqual(events, INVALID);
  assert.ok(max <= LIMITS.inboundBytes);
  assert.deepEqual(g.push(bytes('tail of the long line\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n')).map((e) => e.kind), ["message"]);
});

test("a fragmented flood of oversize lines gives exactly one refusal per line and no dispatch", () => {
  const g = guard();
  const events: F.InboundEvent[] = [];
  const stream = bytes(`${"{".repeat(20000)}\n`.repeat(5));
  for (let i = 0; i < stream.length; i += 777) events.push(...g.push(stream.slice(i, i + 777)));
  assert.deepEqual(events, [...INVALID, ...INVALID, ...INVALID, ...INVALID, ...INVALID]);
  assert.equal(g.buffered(), 0);
});

test("invalid UTF-8, a BOM and grammar errors are -32700", () => {
  const g = guard();
  assert.deepEqual(g.push(Uint8Array.of(0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d, 0x0a)), PARSE);
  assert.deepEqual(g.push(Uint8Array.of(0xef, 0xbb, 0xbf, 0x7b, 0x7d, 0x0a)), PARSE);
  assert.deepEqual(g.push(Uint8Array.of(0xc3, 0x0a)), PARSE);
  for (const bad of ["{", "{'a':1}", '{"a":1,}', "{\"a\":01}", "undefined", "{} {}", '{"a":NaN}', "\r", " ", '{"a":"\u0001"}', "// c", "{} // c"]) {
    for (const e of guard().push(bytes(`${bad}\n`))) assert.deepEqual(e, PARSE[0], bad);
  }
  assert.deepEqual(one("{"), PARSE);
  assert.deepEqual(one("\r"), PARSE);
});

test("duplicate member names at any depth are -32700 and nothing is dispatched", () => {
  for (const dup of [
    '{"id":1,"id":2,"method":"ping"}',
    '{"jsonrpc":"2.0","id":1,"method":"m","params":{"a":1,"a":2}}',
    call(1, '{"type":"dataset","network":"testnet","network":"mainnet","q":"x"}'),
    call(1, '{"type":"dataset","network":"testnet","q":"x","\\u0071":"y"}'),
    '{"jsonrpc":"2.0","id":1,"method":"m","params":{"deep":[{"k":1,"k":1}]}}',
  ]) {
    assert.deepEqual(one(dup), PARSE, dup);
  }
  assert.equal(one(call(1, '{"type":"dataset","network":"testnet","q":"x"}'))[0]?.kind, "message");
});

test("nesting to depth 64 passes and depth 65 is -32700", () => {
  const nested = (n: number): string => `{"jsonrpc":"2.0","id":1,"method":"m","p":${"[".repeat(n)}${"]".repeat(n)}}`;
  assert.equal(one(nested(63))[0]?.kind, "message");
  assert.deepEqual(one(nested(64)), PARSE);
});

test("batches and non-objects are -32600", () => {
  for (const v of ["[]", '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', '"x"', "1", "true", "null"]) assert.deepEqual(one(v), INVALID, v);
});

test("prototype keys in a frame stay inert own members", () => {
  const e = one('{"jsonrpc":"2.0","id":1,"method":"m","params":{"__proto__":{"polluted":true},"constructor":1}}')[0];
  assert.ok(e?.kind === "message");
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.equal(Object.hasOwn((e.message as { params: object }).params, "__proto__"), true);
});

test("a refusal carries nothing of the input", () => {
  for (const e of one('{"secret":"/home/user/.ssh/id_rsa" LEAK')) assert.equal(JSON.stringify(e), '{"kind":"reject","code":-32700}');
});

test("reset discards the unfinished line", () => {
  const g = guard();
  g.push(bytes('{"jsonrpc":"2.0","id":1,'));
  assert.ok(g.buffered() > 0);
  g.reset();
  assert.equal(g.buffered(), 0);
  assert.equal(g.push(bytes('{"jsonrpc":"2.0","id":2,"method":"ping"}\n'))[0]?.kind, "message");
  const h = guard();
  h.push(bytes("x".repeat(20000)));
  h.reset();
  assert.equal(h.push(bytes('{"jsonrpc":"2.0","id":3,"method":"ping"}\n'))[0]?.kind, "message");
});

test("the guard keeps no message between lines and has no import-time state", () => {
  const g = guard();
  const first = g.push(bytes('{"jsonrpc":"2.0","id":1,"method":"a"}\n'))[0];
  const second = g.push(bytes('{"jsonrpc":"2.0","id":2,"method":"b"}\n'))[0];
  assert.ok(first?.kind === "message" && second?.kind === "message");
  assert.deepEqual(first.message, { jsonrpc: "2.0", id: 1, method: "a" });
  assert.deepEqual(second.message, { jsonrpc: "2.0", id: 2, method: "b" });
});

// ---- In-flight IDs ----

test("a duplicate in-flight ID is refused without touching the original", () => {
  const f = F.createInFlight();
  assert.equal(f.begin(1), true);
  assert.equal(f.begin(1), false);
  assert.equal(f.has(1), true);
  assert.equal(f.size(), 1);
  // String "1" is another ID.
  assert.equal(f.begin("1"), true);
  assert.equal(f.size(), 2);
  f.end(1);
  assert.equal(f.has(1), false);
  assert.equal(f.has("1"), true);
  assert.equal(f.begin(1), true);
  f.end("unknown");
  assert.equal(f.size(), 2);
});

test("the in-flight table is bounded", () => {
  const f = F.createInFlight();
  for (let i = 0; i < F.IN_FLIGHT_MAX; i++) assert.equal(f.begin(i), true);
  assert.equal(f.begin("one more"), false);
  assert.equal(f.size(), F.IN_FLIGHT_MAX);
  f.end(0);
  assert.equal(f.begin("one more"), true);
});

// ---- Outbound guard ----

const result = (): ToolResult => {
  const r = buildResult("vera.search_public_evidence", { ...UNBOUND, network: "testnet" }, deniedOutcome("network_disabled"));
  assert.ok(r !== null);
  return r;
};
const frame = (pad: string) => (r: ToolResult): unknown => ({ jsonrpc: "2.0", id: 1, result: { ...r, resultType: "complete", _meta: { pad } } });

test("outbound bound: at the cap passes, one byte over is refused, and nothing is truncated", () => {
  const base = utf8Bytes(JSON.stringify({ pad: "" }));
  const at = F.encodeOutbound({ pad: "x".repeat(LIMITS.outboundBytes - base) });
  assert.ok(at.ok);
  assert.equal(at.bytes, 524288);
  assert.equal(at.text.includes("\n"), false);
  assert.deepEqual(F.encodeOutbound({ pad: "x".repeat(LIMITS.outboundBytes - base + 1) }), { ok: false, reason: "too_large" });
  // Bytes, not characters.
  assert.deepEqual(F.encodeOutbound({ pad: "€".repeat(200000) }), { ok: false, reason: "too_large" });
  assert.equal(F.encodeOutbound({ pad: "€".repeat(100000) }).ok, true);
});

test("a frame is one line: text with line breaks is escaped, and unserializable values are refused", () => {
  const e = F.encodeOutbound({ a: "line\nbreak\r\u2028" });
  assert.ok(e.ok);
  assert.equal(/[\n\r]/.test(e.text), false);
  assert.deepEqual(F.encodeOutbound({ n: 1n }), { ok: false, reason: "unserializable" });
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.deepEqual(F.encodeOutbound(loop), { ok: false, reason: "unserializable" });
  assert.deepEqual(F.encodeOutbound(undefined), { ok: false, reason: "unserializable" });
});

test("the final frame is measured with its envelope; an oversize tool result is replaced once", () => {
  const r = result();
  const small = F.fitToolResponse(frame(""), r);
  assert.ok(small.kind === "frame");
  assert.equal(small.replaced, false);
  assert.equal(small.result, r);
  assert.equal(small.bytes, utf8Bytes(small.text));

  // The result alone fits. With its envelope the frame is exactly at the cap, then one byte over.
  const room = LIMITS.outboundBytes - small.bytes;
  const at = F.fitToolResponse(frame("x".repeat(room)), r);
  assert.ok(at.kind === "frame");
  assert.equal(at.bytes, 524288);
  assert.equal(at.replaced, false);
  const over = F.fitToolResponse(frame("x".repeat(room + 1)), r);
  // One byte over: the shorter fixed replacement is sent instead, measured again, and it fits.
  assert.ok(over.kind === "frame");
  assert.equal(over.replaced, true);
  assert.equal(over.result.structuredContent.outcome.status, "response_too_large");
  assert.ok(over.bytes <= 524288);
  assert.equal(over.text.includes("network_disabled"), false);
  // The envelope alone is too large, so the replacement cannot fit either: fail closed, nothing partial.
  assert.equal(F.fitToolResponse(frame("x".repeat(room + 1000)), r).kind, "fail");
});

test("when the result is what makes the frame too large, the replacement is server/response_too_large", () => {
  const r = result();
  // An adapter envelope whose size follows the result: large for the original, small for the replacement.
  const wrap = (x: ToolResult): unknown => ({
    jsonrpc: "2.0", id: "req-1", result: x, pad: x.structuredContent.outcome.kind === "client" ? "x".repeat(LIMITS.outboundBytes) : "",
  });
  const fitted = F.fitToolResponse(wrap, r);
  assert.ok(fitted.kind === "frame");
  assert.equal(fitted.replaced, true);
  assert.equal(
    fitted.result.content[0].text,
    '{"schemaVersion":"va.evidence-mcp.result.v1","tool":"vera.search_public_evidence","network":"testnet",'
    + '"outcome":{"kind":"server","status":"response_too_large","retryable":false},"remedy":"none"}',
  );
  assert.equal(fitted.result.isError, true);
  assert.equal(fitted.text.includes("network_disabled"), false);
  assert.ok(fitted.bytes <= LIMITS.outboundBytes);
});

test("a wrap that cannot be serialized fails closed", () => {
  assert.deepEqual(F.fitToolResponse(() => ({ n: 1n }), result()), { kind: "fail" });
});

// ---- Cancellation targets (review FIX 1) ----

const cancel = (target: string, id?: string): string => (
  `{"jsonrpc":"2.0",${id === undefined ? "" : `"id":${id},`}"method":"notifications/cancelled","params":{"requestId":${target}}}`
);
const LOSSY_TARGETS = ["1.000000000000000001", "1e-999", "-1e-999", "0.99999999999999999999999", "9007199254740993", "1.5", "1e400"];

// What an adapter does with the guard and the in-flight table: begin requests, and cancel only a live exact target.
function router() {
  const g = guard();
  const live = F.createInFlight();
  const cancelled: F.RequestId[] = [];
  const replies: number[] = [];
  const feed = (line: string): void => {
    for (const e of g.push(bytes(`${line}\n`))) {
      if (e.kind === "reject") replies.push(e.code);
      else if (e.id !== undefined) { if (!live.begin(e.id)) replies.push(-32600); }
      else if (e.cancels !== undefined && live.has(e.cancels)) cancelled.push(e.cancels);
    }
  };
  return { live, cancelled, replies, feed };
}

test("review FIX 1: a rounded cancellation target is dropped and selects no live request", () => {
  // The reviewer's two cases: 1.000000000000000001 converts to 1, and 1e-999 converts to 0.
  assert.equal(Number("1.000000000000000001"), 1);
  assert.equal(Number("1e-999"), 0);
  const r = router();
  r.feed('{"jsonrpc":"2.0","id":1,"method":"tools/call"}');
  r.feed('{"jsonrpc":"2.0","id":0,"method":"tools/call"}');
  r.feed('{"jsonrpc":"2.0","id":"1","method":"tools/call"}');
  r.feed('{"jsonrpc":"2.0","id":"0","method":"tools/call"}');
  assert.equal(r.live.size(), 4);
  for (const target of LOSSY_TARGETS) {
    assert.deepEqual(one(cancel(target)), [], target);
    r.feed(cancel(target));
  }
  // Nothing was cancelled, nothing was answered, and every sibling is still live.
  assert.deepEqual(r.cancelled, []);
  assert.deepEqual(r.replies, []);
  assert.equal(r.live.size(), 4);
});

test("an exact cancellation target keeps its type and reaches only the matching live request", () => {
  for (const [target, id] of [["1", 1], ["0", 0], ["1.0", 1], ["1e0", 1], ["-7", -7], ["9007199254740991", 9007199254740991], ['"1"', "1"], ['"0"', "0"], ['""', ""], ['"1.000000000000000001"', "1.000000000000000001"]] as [string, F.RequestId][]) {
    const [e] = one(cancel(target));
    assert.ok(e?.kind === "message", target);
    assert.equal(e.cancels, id, target);
    assert.equal(typeof e.cancels, typeof id, target);
    assert.equal(e.id, undefined);
  }
  const r = router();
  r.feed('{"jsonrpc":"2.0","id":1,"method":"tools/call"}');
  r.feed('{"jsonrpc":"2.0","id":"1","method":"tools/call"}');
  r.feed('{"jsonrpc":"2.0","id":2,"method":"tools/call"}');
  r.feed(cancel('"1"'));
  assert.deepEqual(r.cancelled, ["1"]);
  r.feed(cancel("1"));
  assert.deepEqual(r.cancelled, ["1", 1]);
  // Number 2 and string "2" are different requests: only the live one can be reached.
  r.feed(cancel('"2"'));
  assert.deepEqual(r.cancelled, ["1", 1]);
  assert.equal(r.live.has(2), true);
});

test("cancellation ordering: before the request, after it ended and across a reused ID are all inert", () => {
  const r = router();
  // Before the request exists.
  r.feed(cancel("5"));
  assert.deepEqual(r.cancelled, []);
  r.feed('{"jsonrpc":"2.0","id":5,"method":"tools/call"}');
  assert.equal(r.live.has(5), true);
  // After it ended.
  r.live.end(5);
  r.feed(cancel("5"));
  assert.deepEqual(r.cancelled, []);
  // A reused ID is a new request; a rounded target still cannot reach it.
  r.feed('{"jsonrpc":"2.0","id":5,"method":"tools/call"}');
  r.feed(cancel("5.000000000000000001"));
  assert.deepEqual(r.cancelled, []);
  assert.equal(r.live.has(5), true);
  r.feed(cancel("5"));
  assert.deepEqual(r.cancelled, [5]);
  // A duplicate in-flight request is refused and the original stays cancellable.
  r.feed('{"jsonrpc":"2.0","id":5,"method":"tools/call"}');
  assert.deepEqual(r.replies, [-32600]);
  assert.equal(r.live.has(5), true);
});

test("a cancellation with a missing or non-scalar target is dropped without a reply", () => {
  for (const target of ["null", "true", "[1]", '{"id":1}', "[]"]) assert.deepEqual(one(cancel(target)), [], target);
  for (const line of [
    '{"jsonrpc":"2.0","method":"notifications/cancelled"}',
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{}}',
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":[1]}',
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"reason":"x","other":{"requestId":1}}}',
  ]) assert.deepEqual(one(line), [], line);
});

test("the request form of a cancellation with a bad target is -32600; other methods are untouched", () => {
  for (const target of [...LOSSY_TARGETS, "null", "[1]"]) assert.deepEqual(one(cancel(target, "7")), INVALID, target);
  // With an exact target it is an ordinary request and names no cancellation.
  const [request] = one(cancel("1", "7"));
  assert.ok(request?.kind === "message");
  assert.equal(request.id, 7);
  assert.equal(request.cancels, undefined);
  // The same token under another method is not a cancellation target.
  for (const line of [
    '{"jsonrpc":"2.0","method":"notifications/progress","params":{"requestId":1.000000000000000001}}',
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"requestId":1e-999}}',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}',
  ]) {
    const [e] = one(line);
    assert.ok(e?.kind === "message", line);
    assert.equal(e.cancels, undefined);
  }
});

test("a dropped cancellation leaves the guard in step, whole or fragmented", () => {
  const stream = bytes(`${cancel("1.000000000000000001")}\n${cancel("1")}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n`);
  const whole = guard().push(stream);
  assert.deepEqual(whole.map((e) => (e.kind === "message" ? [e.id, e.cancels] : e.code)), [[undefined, 1], [2, undefined]]);
  const g = guard();
  const events: F.InboundEvent[] = [];
  for (const byte of stream) events.push(...g.push(Uint8Array.of(byte)));
  assert.deepEqual(events, whole);
  assert.equal(g.buffered(), 0);
});
