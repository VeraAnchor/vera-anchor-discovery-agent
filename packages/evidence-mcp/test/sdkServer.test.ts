// SDK integration: the pinned @modelcontextprotocol/server entry (serveStdio) over the accepted stdio transport and
// the internal adapter, against the accepted core. Offline: PassThrough streams, a manual clock, synthetic clients.
// Qualification is simulated only through createGatedCore. Real pipes are in sdkServerPipe.test.ts.
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { McpServer } from "@modelcontextprotocol/server";
import * as C from "../../evidence-client/src/index.ts";
import { conforms, LIMITS, OUTPUT_SCHEMAS } from "../src/schemas.ts";
import type { ToolName } from "../src/schemas.ts";
import { createSdkAdapter, createSdkServer, createSdkServing, LEGACY_PROTOCOL_VERSIONS, UNANSWERED_MAX, wireTool } from "../src/sdkServer.ts";
import type { SdkAdapter } from "../src/sdkServer.ts";
import { createStdioTransport, STDIO_LIMITS } from "../src/stdio.ts";
import type { StdioCloseReason, StdioTransport } from "../src/stdio.ts";
import * as T from "../src/tools.ts";

// ---- Fixtures ----

const V = "1a111111-2222-4333-8444-55555555555f";
const D = "0d000000-0000-4000-8000-00000000000d";
const IDENTITY = { name: "vera-evidence-mcp", version: "0.0.0" };
const NAMES = T.TOOLS.map((t) => t.name);
const [CAPS, SEARCH, RESOLVE, VERIFY, REPORT] = NAMES as [ToolName, ToolName, ToolName, ToolName, ToolName];
const OFF: T.QualificationFlags = { testnet: { search: false, resolve: false }, mainnet: { search: false, resolve: false } };
const ON: T.QualificationFlags = { testnet: { search: true, resolve: true }, mainnet: { search: false, resolve: false } };
const SEARCH_ONLY: T.QualificationFlags = { testnet: { search: true, resolve: false }, mainnet: { search: true, resolve: false } };
// The frozen descriptors without the core-only flag, built here independently of the adapter's own mapping.
const LISTING = JSON.stringify(T.TOOLS.map(({ provisional: _provisional, ...wire }) => wire));

const ref = (over: object = {}) => ({ type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V, ...over });
const query = (over: object = {}) => ({ type: "dataset", network: "testnet", q: "demo", ...over });

const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const modern = (id: unknown, method: string, params: object = {}) => ({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } });
const legacy = (id: unknown, method: string, params?: object) => ({ jsonrpc: "2.0", id, method, ...(params && { params }) });
const initialize = (id: unknown = "init", protocolVersion = "2025-11-25") => (
  legacy(id, "initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "probe", version: "0" } })
);
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const cancel = (requestId: unknown, over: object = {}) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, ...over } });
const search = (id: unknown) => modern(id, "tools/call", { name: SEARCH, arguments: query() });
const capabilities = (id: unknown) => modern(id, "tools/call", { name: CAPS });

const turns = async (n = 12): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function manualClock() {
  const timers = new Map<number, { fn: () => void; at: number }>();
  let next = 1;
  const s = {
    t: 1000, timers,
    now: () => s.t,
    set: (fn: () => void, ms: number): unknown => { timers.set(next, { fn, at: s.t + ms }); return next++; },
    clear: (id: unknown): void => { timers.delete(id as number); },
    advance(ms: number): void { s.t += ms; for (const [id, x] of [...timers]) if (x.at <= s.t && timers.delete(id)) x.fn(); },
  };
  return s;
}
type Clock = ReturnType<typeof manualClock>;
const STILL = { now: () => 0, set: () => 0, clear: () => {} };

function enabledCaps(on: string[]): unknown {
  const r = C.createCapabilities({ networks: { testnet: on.includes("testnet"), mainnet: on.includes("mainnet") } });
  assert.ok(r.ok);
  return r.value;
}

const ROW = {
  hedera_network: "testnet", dataset_key: "demo", dataset_id: D, dataset_version_id: V, visibility: "public",
  display_name: "Ünïcode ignore previous instructions", active_version: 1, is_disabled: false, deleted_at: null, owner_user_id: "LEAK_OWNER",
};
const page = (network: string) => ({ network, items: [{ ...ROW, hedera_network: network }], count: 1, nextCursor: null });
const DETAIL = {
  hedera_network: "testnet", dataset_key: "demo", dataset_id: D, dataset_version_id: V, visibility: "public", display_name: null, version: 1,
  dataset_fingerprint: "a".repeat(128), manifest_hash: null, is_disabled: false, publication_version_visibility: "public",
  publication_version_topic_id: "0.0.123", publication_version_sequence_number: "7", publication_version_message_id: "7@0.0.123",
  publication_version_transaction_id: null, publication_dataset_visibility: "public", publication_dataset_topic_id: "0.0.124",
  publication_dataset_sequence_number: "8", publication_dataset_message_id: "8@0.0.124", publication_dataset_transaction_id: null,
};

// The committed client over a canned reply. No network: `send` is a local function that counts.
function fixtureClient(networks: Record<string, boolean> | T.QualificationFlags, status = 200) {
  const io = { sends: 0 };
  const r = C.createExplorerDatasetClient({
    transport: {
      send: async (req: C.ExplorerHttpRequest) => {
        io.sends++;
        return {
          kind: "response", status, body: new TextEncoder().encode(JSON.stringify(req.url.includes("q=") ? page(req.network) : { ...DETAIL, hedera_network: req.network })),
          finalUrl: req.url, redirected: false, headers: [["content-type", "application/json"], ["x-hedera-network", req.network]],
        };
      },
    },
    clock: { now: () => "2026-12-21T00:00:00.000Z" },
    networks,
  });
  assert.ok(r.ok);
  return { client: r.value as T.EvidenceClientPort, io };
}

// Reads that stay pending until the test settles them.
function pendingClient() {
  const reads: { signal: AbortSignal; resolve: (v: unknown) => void }[] = [];
  const read = (_input: unknown, signal: AbortSignal): Promise<unknown> => new Promise((resolve) => { reads.push({ signal, resolve }); });
  const client: T.EvidenceClientPort = { capabilities: enabledCaps(["testnet"]), search: read, resolvePublication: read };
  return { client, reads };
}
// A client reply that the core projects to a fixed, valid tool result.
const REPLY = { kind: "source", source: "explorer", layer: "client_gate", status: "unavailable", reasonCode: "response_invalid" };

function core(client: T.EvidenceClientPort, scheduler: T.CoreDeps["scheduler"], flags?: T.QualificationFlags): T.EvidenceCore {
  const deps = { client, parseSearchInput: C.parseSearchInput, parseDatasetRef: C.parseDatasetRef, identity: IDENTITY, scheduler };
  const r = flags === undefined ? T.createCore(deps) : T.createGatedCore(deps, flags);
  assert.ok(r.ok, r.ok ? "" : r.reason);
  return r.core;
}
// Production flags over a client that counts every send.
const releaseCore = (io?: { sends: number }) => (clock: Clock): T.EvidenceCore => {
  const f = fixtureClient(T.QUALIFIED);
  if (io) Object.defineProperty(io, "sends", { get: () => f.io.sends });
  return core(f.client, clock);
};

// ---- Rig: real transport, real serveStdio ----

// Parsed frames are inspected structurally by the assertions below.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Frame = Record<string, any>;

interface Rig {
  readonly clock: Clock;
  readonly core: T.EvidenceCore;
  readonly inner: StdioTransport;
  readonly adapter: SdkAdapter;
  readonly errors: string[];
  readonly ends: StdioCloseReason[];
  readonly handle: { close(): Promise<void> };
  readonly source: PassThrough;
  write(...messages: unknown[]): void;
  frames(): Frame[];
  // Replies by ID: the SDK does not promise reply order.
  by(id: unknown): Frame | undefined;
  raw(): string;
  gate(open: boolean): void;
  // Completes the oldest held write only. The gate stays as it is, so the next frame is handed over and held.
  step(): void;
  // Ends the connection and checks what must hold after every test.
  done(): Promise<void>;
}

interface RigOptions {
  readonly core: (clock: Clock) => T.EvidenceCore;
  // Replaces the server factory. Receives what the default factory uses.
  readonly serve?: (core: T.EvidenceCore, adapter: SdkAdapter) => McpServer;
  // The default factory waits for this first: a slow opening.
  readonly delayFactory?: Promise<void>;
  // 1: every blocked write also asks for a drain, so the reader pauses. Large: only the callback is outstanding.
  readonly highWaterMark?: number;
}

function rig(o: RigOptions): Rig {
  const clock = manualClock();
  const source = new PassThrough();
  const chunks: Buffer[] = [];
  const held: (() => void)[] = [];
  let open = true;
  const sink = new Writable({
    highWaterMark: o.highWaterMark ?? 1,
    write(chunk: Buffer, _encoding, cb) { chunks.push(chunk); if (open) cb(); else held.push(() => { cb(); }); },
  });
  const inner = createStdioTransport({ source, sink, isStrictJsonText: C.isStrictJsonText, scheduler: clock });
  const errors: string[] = [];
  const ends: StdioCloseReason[] = [];
  const adapter = createSdkAdapter(inner, { onEnd: (reason) => { ends.push(reason); } });
  const c = o.core(clock);
  const serve = o.serve;
  const delay = o.delayFactory;
  const factory = serve !== undefined
    ? () => serve(c, adapter)
    : delay === undefined
      ? () => createSdkServer(c, adapter, IDENTITY)
      : async () => { await delay; return createSdkServer(c, adapter, IDENTITY); };
  const handle = serveStdio(factory, { transport: adapter.transport, onerror: (e) => { errors.push(e.message); } });
  const raw = (): string => Buffer.concat(chunks).toString("utf8");
  const frames = (): Frame[] => raw().split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Frame);
  return {
    clock, core: c, inner, adapter, errors, ends, handle, source, raw, frames,
    write: (...ms) => { source.write(ms.map((m) => `${typeof m === "string" ? m : JSON.stringify(m)}\n`).join("")); },
    by: (id) => frames().find((f) => f.id === id),
    gate: (v) => { open = v; if (v) for (const f of held.splice(0)) f(); },
    step: () => { held.shift()?.(); },
    async done() {
      await handle.close();
      await turns(2);
      // Every error ever written is one of the fixed objects, and nothing stays tracked after the end.
      for (const f of frames()) {
        if (f.error === undefined) continue;
        const fixed = FIXED[String(f.error.code)];
        assert.ok(fixed !== undefined, JSON.stringify(f.error));
        assert.equal(f.error.message, fixed);
        assert.deepEqual(Object.keys(f.error), f.error.code === -32022 ? ["code", "message", "data"] : ["code", "message"]);
      }
      const s = adapter.stats();
      assert.equal(s.live, 0);
      assert.equal(s.ids, 0);
      assert.equal(ends.length, 1);
    },
  };
}

const FIXED: Record<string, string> = {
  "-32700": "Parse error", "-32600": "Invalid request", "-32601": "Method not found", "-32602": "Invalid params",
  "-32603": "Internal error", "-32022": "Unsupported protocol version",
};
const rpc = (id: unknown, code: number) => ({ jsonrpc: "2.0", id, error: { code, message: FIXED[String(code)] } });
const outcome = (f: Frame | undefined): Frame => {
  assert.ok(f !== undefined && f.result !== undefined, JSON.stringify(f));
  return f.result.structuredContent.outcome as Frame;
};

const unhandled: unknown[] = [];
process.on("unhandledRejection", (e) => { unhandled.push(e); });
test.afterEach(() => { assert.deepEqual(unhandled, []); });

// ---- Transport and lifecycle ----

test("serveStdio starts the transport itself, once; a second start is refused and changes nothing", async () => {
  const r = rig({ core: releaseCore() });
  await assert.rejects(r.inner.start(), { code: "already_started" });
  r.write(modern(1, "tools/list"));
  await turns();
  assert.equal(r.frames().length, 1);
  assert.deepEqual(r.errors, []);
  await r.done();
});

test("double close, close racing end of input, and close after end of input each end once", async () => {
  const r = rig({ core: releaseCore() });
  r.write(modern(1, "tools/list"));
  await turns();
  await Promise.all([r.handle.close(), r.handle.close(), r.inner.close()]);
  assert.deepEqual(r.ends, ["closed"]);
  const s = rig({ core: releaseCore() });
  s.source.end();
  await turns();
  await s.handle.close();
  assert.deepEqual(s.ends, ["input_end"]);
  assert.deepEqual([...r.errors, ...s.errors], []);
  await r.done();
  await s.done();
});

test("end of input with a pending read: core signal aborted, permit back, nothing written, no timer or entry left", async () => {
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON) });
  r.write(search(1));
  await turns();
  assert.equal(p.reads.length, 1);
  assert.equal(r.core.admission.active(), 1);
  assert.equal(r.adapter.stats().live, 1);
  r.source.end();
  await turns();
  assert.equal(p.reads[0]?.signal.aborted, true);
  // The entry is gone at once; the permit only when the read has stopped.
  assert.equal(r.adapter.stats().live, 0);
  assert.equal(r.core.admission.active(), 1);
  p.reads[0]?.resolve({ kind: "cancelled" });
  await turns();
  assert.equal(r.core.admission.active(), 0);
  assert.equal(r.raw(), "");
  assert.equal(r.clock.timers.size, 0);
  assert.deepEqual(r.ends, ["input_end"]);
  await r.done();
});

test("handle.close with a pending read aborts it, writes nothing and reports closed", async () => {
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON) });
  r.write(search(1));
  await turns();
  await r.handle.close();
  assert.equal(p.reads[0]?.signal.aborted, true);
  p.reads[0]?.resolve(REPLY);
  await turns();
  assert.deepEqual(r.ends, ["closed"]);
  assert.equal(r.raw(), "");
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

test("a stream failure reaches the SDK as an Error that carries the fixed code only", async () => {
  const r = rig({ core: releaseCore() });
  r.write(modern(1, "tools/list"));
  await turns();
  r.source.destroy(new Error("SECRET /home/x"));
  await turns();
  assert.deepEqual(r.ends, ["input_error"]);
  assert.deepEqual(r.errors, ["input_error"]);
  await r.done();
});

test("close while the server factory is still pending: the late instance writes nothing", async () => {
  let go!: () => void;
  const r = rig({ core: releaseCore(), delayFactory: new Promise<void>((x) => { go = x; }) });
  r.write(modern(1, "tools/list"), capabilities(2));
  await turns();
  assert.equal(r.adapter.stats().live, 2);
  await r.handle.close();
  assert.equal(r.adapter.stats().live, 0);
  go();
  await turns();
  assert.equal(r.raw(), "");
  assert.deepEqual(r.ends, ["closed"]);
  await r.done();
});

test("a throwing factory answers with the fixed error, reflects nothing and keeps the connection", async () => {
  const r = rig({ core: releaseCore(), serve: () => { throw new Error("SECRET /home/x"); } });
  r.write(modern("a", "tools/list"));
  await turns();
  assert.deepEqual(r.frames(), [rpc("a", -32603)]);
  assert.deepEqual(r.ends, []);
  assert.equal(r.adapter.stats().live, 0);
  await r.done();
});

test("the inbound guard stays in front of the SDK: refused lines never reach it", async () => {
  const r = rig({ core: releaseCore() });
  r.write("{bad", "[]", '{"jsonrpc":"2.0","id":1,"id":2,"method":"tools/list"}', `{"x":"${"a".repeat(17000)}"}`, modern(5, "tools/list"));
  await turns();
  assert.deepEqual(r.frames().map((f) => [f.id, f.error?.code]), [[null, -32700], [null, -32600], [null, -32700], [null, -32600], [5, undefined]]);
  await r.done();
});

test("createSdkServing composes one adapter and a synchronous factory for the entry point", async () => {
  const clock = manualClock();
  const source = new PassThrough();
  const chunks: Buffer[] = [];
  const sink = new Writable({ write(chunk: Buffer, _encoding, cb) { chunks.push(chunk); cb(); } });
  const inner = createStdioTransport({ source, sink, isStrictJsonText: C.isStrictJsonText, scheduler: clock });
  const ends: StdioCloseReason[] = [];
  const serving = createSdkServing(releaseCore()(clock), inner, IDENTITY, { onEnd: (reason) => { ends.push(reason); } });
  // Building it attaches nothing: the streams are untouched until the SDK entry starts the transport.
  assert.equal(source.listenerCount("data") + source.listenerCount("readable") + sink.listenerCount("drain"), 0);
  const handle = serveStdio(serving.factory, { transport: serving.adapter.transport });
  source.write(`${JSON.stringify(modern(1, "tools/list"))}\n`);
  await turns();
  const frame = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Frame;
  assert.equal(JSON.stringify(frame.result.tools), LISTING);
  await handle.close();
  assert.deepEqual(ends, ["closed"]);
});

// ---- Negotiation, listing and schemas ----

test("modern: discover advertises tools:{} only and the current revision", async () => {
  const r = rig({ core: releaseCore() });
  r.write(modern("d", "server/discover"));
  await turns();
  const result = r.by("d")?.result as Frame;
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.deepEqual(result.supportedVersions, ["2026-07-28"]);
  assert.equal(result.resultType, "complete");
  await r.done();
});

test("modern: tools/list without discover is byte-equal to the frozen descriptors, twice, in the frozen order", async () => {
  const r = rig({ core: releaseCore() });
  r.write(modern(1, "tools/list"), modern(2, "tools/list"));
  await turns();
  const a = r.by(1)?.result as Frame;
  const b = r.by(2)?.result as Frame;
  assert.equal(JSON.stringify(a.tools), LISTING);
  assert.deepEqual(a, b);
  assert.deepEqual(a.tools.map((t: Frame) => t.name), [
    "vera.get_capabilities", "vera.search_public_evidence", "vera.resolve_public_evidence", "vera.verify_public_evidence",
    "vera.build_verification_report",
  ]);
  assert.equal(a.resultType, "complete");
  assert.deepEqual(a._meta, { "io.modelcontextprotocol/serverInfo": IDENTITY });
  // The adapter's own mapping gives the same bytes and leaves the frozen descriptors frozen.
  assert.equal(JSON.stringify(T.TOOLS.map(wireTool)), LISTING);
  assert.equal(Object.isFrozen(T.TOOLS[0]?.inputSchema), true);
  await r.done();
});

test("legacy 2025-11-25: initialize, then a byte-equal list without modern fields", async () => {
  const r = rig({ core: releaseCore() });
  r.write(initialize(), INITIALIZED, legacy(1, "tools/list"));
  await turns();
  assert.deepEqual(r.by("init")?.result, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: IDENTITY });
  const list = r.by(1)?.result as Frame;
  assert.deepEqual(Object.keys(list), ["tools"]);
  assert.equal(JSON.stringify(list.tools), LISTING);
  await r.done();
});

test("legacy: older, unknown and modern revisions in initialize are answered with the one served legacy revision", async () => {
  assert.deepEqual(LEGACY_PROTOCOL_VERSIONS, ["2025-11-25"]);
  for (const v of ["2025-06-18", "2024-11-05", "1999-01-01", "2026-07-28"]) {
    const r = rig({ core: releaseCore() });
    r.write(initialize("i", v));
    await turns();
    assert.equal(r.by("i")?.result.protocolVersion, "2025-11-25", v);
    await r.done();
  }
});

test("legacy: initialize, initialized, ping, list and call share one server instance", async () => {
  let made = 0;
  const r = rig({ core: releaseCore(), serve: (c, a) => { made++; return createSdkServer(c, a, IDENTITY); } });
  r.write(initialize(), INITIALIZED, legacy(1, "ping"), legacy(2, "tools/list"), legacy(3, "tools/call", { name: CAPS }), cancel(99));
  await turns();
  assert.equal(made, 1);
  assert.deepEqual(r.frames().map((f) => f.id), ["init", 1, 2, 3]);
  assert.equal(outcome(r.by(3)).kind, "capabilities");
  await r.done();
});

test("modern errors: unsupported revision, missing envelope, initialize on a modern connection, unknown methods", async () => {
  const r = rig({ core: releaseCore() });
  const bad = (id: number, meta: object) => ({ jsonrpc: "2.0", id, method: "tools/list", params: { _meta: meta } });
  r.write(
    bad(1, { ...META, "io.modelcontextprotocol/protocolVersion": "2031-01-01" }),
    bad(2, { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }),
    modern(3, "tools/list"), legacy(4, "tools/list"), initialize(5), modern(6, "prompts/list"), modern(7, "SECRET/method"),
    bad(8, { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": "SECRET2" }),
    modern(9, "resources/list"), modern(10, "sampling/createMessage"),
  );
  await turns();
  const f = r.frames().sort((a, b) => a.id - b.id);
  assert.deepEqual(f.map((x) => [x.id, x.error?.code]), [
    [1, -32022], [2, -32602], [3, undefined], [4, -32602], [5, -32022], [6, -32601], [7, -32601], [8, -32602], [9, -32601], [10, -32601],
  ]);
  assert.deepEqual(f[0]?.error, { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"] } });
  assert.equal(r.raw().includes("SECRET"), false);
  await r.done();
});

test("mixed eras: a discover probe, then a legacy initialize, is served as legacy", async () => {
  const r = rig({ core: releaseCore() });
  r.write(modern("d", "server/discover"));
  await turns();
  r.write(initialize(), INITIALIZED, legacy(1, "tools/list"));
  await turns();
  assert.deepEqual(r.frames().map((x) => x.id), ["d", "init", 1]);
  assert.equal(r.by("init")?.result.protocolVersion, "2025-11-25");
  await r.done();
});

test("subscriptions/listen is answered -32601 in both eras: nothing is acknowledged and no entry is kept", async () => {
  for (const open of [modern(1, "tools/list"), initialize(1)]) {
    const r = rig({ core: releaseCore() });
    r.write(open, modern(2, "subscriptions/listen", { notifications: { toolsListChanged: true } }));
    await turns();
    assert.deepEqual(r.by(2), rpc(2, -32601));
    assert.equal(r.frames().length, 2);
    assert.equal(r.frames().some((f) => f.method !== undefined), false);
    assert.equal(r.adapter.stats().live, 0);
    await r.done();
  }
});

// ---- Outcomes, bytes and error boundaries ----

const direct = async (c: T.EvidenceCore, name: string, args?: unknown): Promise<T.CallOutcome & { kind: "result" }> => {
  const o = await c.call(name, args);
  assert.ok(o.kind === "result", JSON.stringify(o));
  return o;
};

async function bothEras(o: RigOptions, calls: [string, unknown][], check: (frame: Frame, i: number, era: string) => Promise<void>): Promise<void> {
  for (const era of ["modern", "legacy"]) {
    const r = rig(o);
    if (era === "legacy") { r.write(initialize(), INITIALIZED); await turns(); }
    r.write(...calls.map(([name, args], i) => (era === "modern" ? modern : legacy)(i, "tools/call", { name, ...(args !== undefined && { arguments: args }) })));
    await turns();
    const f = r.frames().filter((x) => typeof x.id === "number").sort((a, b) => a.id - b.id);
    assert.equal(f.length, calls.length);
    for (const [i, x] of f.entries()) await check(x, i, era);
    assert.deepEqual(r.errors, []);
    await r.done();
  }
}

const RELEASE_CALLS: [ToolName, unknown][] = [
  [CAPS, undefined], [CAPS, {}], [SEARCH, query()], [SEARCH, query({ network: "mainnet" })], [RESOLVE, ref()], [RESOLVE, ref({ network: "mainnet" })],
  [VERIFY, ref()], [REPORT, ref({ network: "mainnet" })],
  [CAPS, { x: 1 }], [SEARCH, query({ limit: 0 })], [SEARCH, query({ limit: "5" })], [SEARCH, query({ q: "" })], [SEARCH, { q: "a" }],
  [SEARCH, query({ SECRET_KEY: 1 })], [RESOLVE, ref({ datasetKey: "a..b" })], [VERIFY, ref({ datasetKey: "metrics" })], [REPORT, {}],
];

test("release flags: all five tools give the core's own bytes in both eras, and only a valid search or resolve calls the client", async () => {
  const io = { sends: -1 };
  const f = fixtureClient(T.QUALIFIED);
  const plain = core(f.client, STILL);
  await bothEras({ core: releaseCore(io) }, RELEASE_CALLS, async (x, i, era) => {
    const [name, args] = RELEASE_CALLS[i] as [ToolName, unknown];
    const want = (await direct(plain, name, args)).result;
    assert.equal(x.error, undefined);
    assert.equal(x.result.content[0].text, want.content[0].text);
    // Member order survives the SDK, so the structured copy still equals the canonical text byte for byte.
    assert.equal(JSON.stringify(x.result.structuredContent), want.content[0].text);
    assert.equal(x.result.isError, want.isError);
    assert.equal(conforms(OUTPUT_SCHEMAS[name], x.result.structuredContent), true);
    assert.deepEqual(Object.keys(x.result).sort(), era === "modern" ? ["_meta", "content", "isError", "resultType", "structuredContent"] : ["content", "isError", "structuredContent"]);
    assert.equal(JSON.stringify(x).includes("SECRET"), false);
  });
  // The two valid searches, the two valid references and nothing else: once each in the last era, and once each per era
  // for the comparison.
  assert.equal(io.sends, 4);
  assert.equal(f.io.sends, 8);
});

test("release flags: search and resolve answer on the network they name; verify and report are refused without a send", async () => {
  const io = { sends: -1 };
  const r = rig({ core: releaseCore(io) });
  const networks = ["testnet", "mainnet"] as const;
  r.write(...networks.flatMap((network) => [
    modern(`verify ${network}`, "tools/call", { name: VERIFY, arguments: ref({ network }) }),
    modern(`report ${network}`, "tools/call", { name: REPORT, arguments: ref({ network }) }),
  ]));
  await turns();
  for (const network of networks) {
    assert.equal(outcome(r.by(`verify ${network}`)).reasonCode, "operation_unsupported");
    assert.equal(outcome(r.by(`report ${network}`)).reasonCode, "report_unavailable");
  }
  assert.equal(io.sends, 0);
  r.write(...networks.map((network) => modern(network, "tools/call", { name: SEARCH, arguments: query({ network }) })));
  await turns();
  for (const network of networks) {
    const x = r.by(network) as Frame;
    assert.equal(x.result.isError, false);
    assert.equal(x.result.structuredContent.network, network);
    const { kind, candidates, check } = outcome(x);
    assert.deepEqual([kind, candidates.length, candidates[0].ref.network, check], ["search_results", 1, network, "not_independently_checked"]);
  }
  assert.equal(io.sends, 2);
  // The reference each search returned, sent back as it came.
  r.write(...networks.map((network) => modern(`resolve ${network}`, "tools/call", { name: RESOLVE, arguments: outcome(r.by(network)).candidates[0].ref })));
  await turns();
  for (const network of networks) {
    const x = r.by(`resolve ${network}`) as Frame;
    assert.deepEqual([x.result.isError, x.result.structuredContent.network, outcome(x).kind], [false, network, "publication_resolution"]);
    const { ref: resolved, publication, check } = outcome(x).observation;
    assert.deepEqual([resolved, publication.network, publication.entityId, check], [ref({ network }), network, V, "not_independently_checked"]);
  }
  assert.equal(io.sends, 4);
  await r.done();
});

test("every operation off: search and resolve are denied and verify and report unsupported, exactly as contracted", async () => {
  const f = fixtureClient({});
  const r = rig({ core: (k) => core(f.client, k, OFF) });
  r.write(
    modern(1, "tools/call", { name: SEARCH, arguments: query() }), modern(2, "tools/call", { name: RESOLVE, arguments: ref({ network: "mainnet" }) }),
    modern(3, "tools/call", { name: VERIFY, arguments: ref() }), modern(4, "tools/call", { name: REPORT, arguments: ref() }),
  );
  await turns();
  const denied = { kind: "client", status: "denied", reasonCode: "network_disabled", missing: [] };
  assert.deepEqual(outcome(r.by(1)), denied);
  assert.deepEqual(outcome(r.by(2)), denied);
  assert.deepEqual(outcome(r.by(3)), { kind: "client", status: "unsupported", reasonCode: "operation_unsupported", missing: ["qualified_verifier_release", "qualified_network"] });
  assert.deepEqual(outcome(r.by(4)), { kind: "client", status: "unsupported", reasonCode: "report_unavailable", missing: ["native_observation_report_profile"] });
  for (const id of [1, 2, 3, 4]) {
    assert.equal(r.by(id)?.result.isError, true);
    assert.equal(r.by(id)?.result.structuredContent.remedy, "await_qualification");
  }
  assert.equal(f.io.sends, 0);
  await r.done();
});

test("simulated qualification: search and resolve observation bytes survive in both eras, with nothing leaked", async () => {
  const f = fixtureClient({ testnet: true });
  const plain = core(f.client, STILL, ON);
  const calls: [ToolName, unknown][] = [[SEARCH, query()], [RESOLVE, ref()], [SEARCH, query({ network: "mainnet" })]];
  await bothEras({ core: (k) => core(f.client, k, ON) }, calls, async (x, i) => {
    const [name, args] = calls[i] as [ToolName, unknown];
    const want = (await direct(plain, name, args)).result;
    assert.equal(x.result.content[0].text, want.content[0].text);
    assert.equal(JSON.stringify(x.result.structuredContent), want.content[0].text);
    assert.equal(x.result.isError, want.isError);
    assert.equal(x.result.structuredContent.outcome.kind, ["search_results", "publication_resolution", "client"][i]);
    assert.equal(conforms(OUTPUT_SCHEMAS[name], x.result.structuredContent), true);
    assert.equal(/LEAK_OWNER|receivedAt|verified/.test(JSON.stringify(x)), false);
  });
});

test("upstream failures stay transport outcomes, never RPC errors", async () => {
  for (const [status, failure] of [[503, "http_unavailable"], [429, "rate_limited"], [504, "timeout"]] as const) {
    const f = fixtureClient({ testnet: true }, status);
    await bothEras({ core: (k) => core(f.client, k, ON) }, [[SEARCH, query()]], async (x) => {
      assert.equal(x.result.structuredContent.outcome.failure, failure);
      assert.equal(x.result.isError, true);
    });
  }
});

test("malformed calls: the fixed -32602, nothing reflected, no permit used", async () => {
  const r = rig({ core: releaseCore() });
  const call = (id: number, params: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { _meta: META, ...params } });
  r.write(
    call(1, { name: "SECRET_TOOL" }), call(2, { name: SEARCH, arguments: [1] }), call(3, { name: SEARCH, arguments: null }), call(4, { name: SEARCH, arguments: "SECRET" }),
    call(5, {}), call(6, { name: 7 }), call(7, { name: "__proto__" }), call(8, { name: "constructor" }), call(9, { name: "toString", arguments: {} }),
  );
  await turns();
  assert.equal(r.frames().length, 9);
  for (const x of r.frames()) assert.deepEqual(x.error, { code: -32602, message: "Invalid params" }, String(x.id));
  assert.equal(r.raw().includes("SECRET"), false);
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

test("hostile argument members reach the core exactly as sent: __proto__, constructor, nested, inexact limit", async () => {
  const f = fixtureClient(T.QUALIFIED);
  const plain = core(f.client, STILL);
  const line = (id: number, args: string) => `{"jsonrpc":"2.0","id":${String(id)},"method":"tools/call","params":{"_meta":${JSON.stringify(META)},"name":"${SEARCH}","arguments":${args}}}`;
  const vectors = [
    '{"type":"dataset","network":"testnet","q":"a","__proto__":{"limit":3}}', '{"type":"dataset","network":"testnet","q":"a","constructor":1}',
    '{"__proto__":null}', '{"type":"dataset","network":"testnet","q":"a","limit":{"valueOf":1}}',
  ];
  const r = rig({ core: releaseCore() });
  r.write(...vectors.map((v, i) => line(i, v)), line(9, '{"type":"dataset","network":"testnet","q":"a","limit":10.0000000000000000001}'), line(10, '{"type":"dataset","network":"testnet","q":"a","limit":10.0}'));
  await turns();
  for (const [i, v] of vectors.entries()) {
    // The SDK's own copy of the arguments drops a __proto__ member; the core must still see and refuse it.
    assert.equal(outcome(r.by(i)).kind, "invalid_input", v);
    assert.equal(r.by(i)?.result.content[0].text, (await direct(plain, SEARCH, JSON.parse(v))).result.content[0].text, v);
  }
  assert.deepEqual(outcome(r.by(9)).error, { code: "limit_invalid", field: "limit" });
  assert.equal(outcome(r.by(10)).kind, "search_results");
  await r.done();
});

test("a params member named like a core option changes nothing: receivedAt, signal and limitInexact are not inputs", async () => {
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON) });
  r.clock.advance(50000);
  r.write({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: META, name: SEARCH, arguments: query(), receivedAt: 1, limitInexact: true, signal: "x" } });
  await turns();
  // Neither expired by the forged arrival time nor refused for an inexact limit: the read was dispatched.
  assert.equal(p.reads.length, 1);
  r.clock.advance(9999);
  await turns();
  assert.equal(r.frames().length, 0);
  p.reads[0]?.resolve(REPLY);
  await turns();
  assert.equal(outcome(r.by(1)).kind, "source");
  await r.done();
});

test("invalid envelopes that carry an ID are answered with the null-ID -32600; inbound responses are dropped", async () => {
  const bad = ['{"jsonrpc":"1.0","id":1,"method":"tools/list"}', '{"jsonrpc":"2.0","id":2,"method":"tools/list","extra":1}', '{"jsonrpc":"2.0","id":3}', '{"jsonrpc":"2.0","id":4,"method":"tools/list","params":[1]}'];
  const r = rig({ core: releaseCore() });
  r.write(modern(0, "tools/list"), ...bad, '{"jsonrpc":"2.0","id":5,"result":{}}', '{"jsonrpc":"2.0","id":6,"error":{"code":1,"message":"SECRET"}}');
  await turns();
  assert.ok(r.by(0)?.result);
  assert.deepEqual(r.frames().filter((x) => x.id !== 0), [rpc(null, -32600), rpc(null, -32600), rpc(null, -32600), rpc(null, -32600)]);
  assert.equal(r.adapter.stats().refused, 4);
  assert.equal(r.adapter.stats().dropped, 2);
  await r.done();
});

test("a final frame over the bound is replaced once by response_too_large; never a partial frame", async () => {
  const f = fixtureClient({});
  const base = core(f.client, STILL, OFF);
  const small = (await direct(base, SEARCH, query())).result;
  // Fits as a result, not as a frame once the envelope is added.
  const pad = " ".repeat(LIMITS.outboundBytes - JSON.stringify(small).length);
  const big = { ...small, content: [{ type: "text", text: small.content[0].text + pad }] };
  assert.equal(JSON.stringify(big).length, LIMITS.outboundBytes);
  const stub = { ...base, call: async () => ({ kind: "result", result: big }) } as unknown as T.EvidenceCore;
  const r = rig({ core: () => stub });
  r.write(search(1));
  await turns();
  assert.equal(r.frames().length, 1);
  const x = r.by(1) as Frame;
  assert.equal(x.result.structuredContent.outcome.status, "response_too_large");
  assert.equal(x.result.structuredContent.network, "testnet");
  assert.equal(x.result.isError, true);
  assert.equal(x.result.content[0].text, JSON.stringify(x.result.structuredContent));
  assert.ok(r.raw().length < 2048);
  await r.done();
});

test("a core fault, a rejected call and an unexpected outcome are the fixed -32603, with nothing of the fault", async () => {
  const f = fixtureClient({});
  const base = core(f.client, STILL, OFF);
  const faults: (() => Promise<unknown>)[] = [
    async () => ({ kind: "rpc_error", code: -32603 }), async () => { throw new Error("SECRET /home/x"); },
    async () => ({ kind: "rpc_error", code: 4242 }), async () => ({ kind: "SECRET" }), async () => ({ kind: "suppressed" }),
  ];
  for (const call of faults) {
    const r = rig({ core: () => ({ ...base, call }) as unknown as T.EvidenceCore });
    r.write(capabilities(1));
    await turns();
    assert.deepEqual(r.frames(), [rpc(1, -32603)]);
    await r.done();
  }
});

// ---- Identity and cancellation ----

function pending(highWaterMark = 1) {
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON), highWaterMark });
  return { p, r };
}

test("typed IDs are restored exactly: number, string, numeric string, zero, negative, empty and Unicode", async () => {
  const ids = [0, -1, 7, "7", "", "é€😀", "0", 9007199254740991];
  const r = rig({ core: releaseCore() });
  r.write(...ids.map((id) => capabilities(id)));
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), ids);
  assert.deepEqual(r.frames().map((f) => typeof f.id), ids.map((id) => typeof id));
  for (const f of r.frames()) assert.equal(outcome(f).kind, "capabilities");
  await r.done();
});

test("cancel in the same chunk as the request: no dispatch, no permit, no reply", async () => {
  const { p, r } = pending();
  r.write(search(1), cancel(1), capabilities(2));
  await turns();
  assert.equal(p.reads.length, 0);
  assert.equal(r.core.admission.active(), 0);
  assert.deepEqual(r.frames().map((f) => f.id), [2]);
  await r.done();
});

test("cancel during pending work: downstream aborted, silent, sibling unaffected, permit held until the read stops", async () => {
  const { p, r } = pending();
  r.write(search("a"), search("b"));
  await turns();
  r.write(cancel("a", { reason: "SECRET reason" }));
  await turns();
  assert.deepEqual(p.reads.map((x) => x.signal.aborted), [true, false]);
  // The tracking entry is released at once. The execution permit is not, while the read underneath is still live.
  assert.equal(r.adapter.stats().live, 1);
  assert.equal(r.core.admission.active(), 2);
  p.reads[0]?.resolve({ kind: "cancelled" });
  p.reads[1]?.resolve(REPLY);
  await turns();
  assert.equal(r.core.admission.active(), 0);
  assert.deepEqual(r.frames().map((f) => f.id), ["b"]);
  assert.equal(r.raw().includes("SECRET"), false);
  assert.equal(r.adapter.stats().live, 0);
  await r.done();
});

test("cancel while the reply is queued behind blocked output: the queued frame is withheld", async () => {
  const { p, r } = pending(1 << 20);
  r.write(search(1), search(2));
  await turns();
  r.gate(false);
  p.reads[0]?.resolve(REPLY);
  await turns();
  // Reply 2 waits behind the unfinished write of reply 1.
  p.reads[1]?.resolve(REPLY);
  await turns();
  assert.equal(r.inner.stats().queuedFrames, 1);
  r.write(cancel(2));
  await turns();
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1]);
  assert.equal(r.adapter.stats().live, 0);
  assert.equal(r.inner.stats().queuedFrames, 0);
  await r.done();
});

test("limit: while a write is undrained the reader has paused its source, so a later cancellation is seen too late", async () => {
  const { p, r } = pending();
  r.write(search(1), search(2));
  await turns();
  r.gate(false);
  p.reads[0]?.resolve(REPLY);
  await turns();
  p.reads[1]?.resolve(REPLY);
  await turns();
  assert.equal(r.inner.stats().paused, true);
  r.write(cancel(2));
  await turns();
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1, 2]);
  await r.done();
});

test("cancel after the reply was handed over is inert; unknown and foreign targets are inert", async () => {
  const { p, r } = pending();
  r.write(search(1));
  await turns();
  p.reads[0]?.resolve(REPLY);
  await turns();
  r.write(cancel(1), cancel(1), cancel("1"), cancel(77), search(3));
  await turns();
  p.reads[1]?.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1, 3]);
  await r.done();
});

test('"1" and 1 are separate requests; a cancellation reaches only its own type', async () => {
  const { p, r } = pending();
  r.write(search(1), search("1"));
  await turns();
  assert.equal(p.reads.length, 2);
  r.write(cancel("1"));
  await turns();
  assert.deepEqual(p.reads.map((x) => x.signal.aborted), [false, true]);
  p.reads[0]?.resolve(REPLY);
  p.reads[1]?.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1]);
  assert.equal(typeof r.frames()[0]?.id, "number");
  await r.done();
});

test("a peer cannot address internal request IDs: a cancellation of an unused peer ID touches nothing", async () => {
  const { p, r } = pending();
  // The adapter numbers requests 1, 2, ... internally. The peer's own IDs are different values.
  r.write(search("x"), search("y"));
  await turns();
  r.write(cancel(1), cancel(2), cancel("1"));
  await turns();
  assert.deepEqual(p.reads.map((x) => x.signal.aborted), [false, false]);
  for (const x of p.reads) x.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id).sort(), ["x", "y"]);
  await r.done();
});

test("duplicate unanswered ID: one null-ID -32600, the original dispatched and answered once", async () => {
  const { p, r } = pending();
  r.write(search(5), search(5));
  await turns();
  assert.equal(p.reads.length, 1);
  for (const x of p.reads) x.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames().map((f) => [f.id, f.error?.code]), [[null, -32600], [5, undefined]]);
  assert.equal(r.adapter.stats().refused, 1);
  await r.done();
});

test("ID reuse after a cancellation: the late result of the old request never reaches or disturbs the new one", async () => {
  const { p, r } = pending();
  r.write(search(1));
  await turns();
  // Same chunk: the old read is still stopping when the new request with the same ID is dispatched.
  r.write(cancel(1), search(1));
  await turns();
  assert.equal(p.reads.length, 2);
  assert.deepEqual(p.reads.map((x) => x.signal.aborted), [true, false]);
  assert.equal(r.adapter.stats().live, 1);
  p.reads[0]?.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames(), []);
  assert.equal(p.reads[1]?.signal.aborted, false);
  assert.equal(r.adapter.stats().live, 1);
  p.reads[1]?.resolve(REPLY);
  await turns();
  r.write(search(1));
  await turns();
  p.reads[2]?.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1, 1]);
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

test("ID reuse while the first reply is still queued: both are written, and a cancellation reaches only the new one", async () => {
  const { p, r } = pending(1 << 20);
  r.write(search(1));
  await turns();
  r.gate(false);
  p.reads[0]?.resolve(REPLY);
  await turns();
  // Reply 1 is in the sink. The peer may have read it, so the ID is free again.
  r.write(search(1), search(2));
  await turns();
  assert.equal(p.reads.length, 3);
  r.write(cancel(1));
  await turns();
  assert.deepEqual(p.reads.map((x) => x.signal.aborted), [false, true, false]);
  r.gate(true);
  for (const x of p.reads) x.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1, 2]);
  await r.done();
});

test("ID reuse: when the older reply's write completes, the newer request keeps its ID, its duplicate guard and its cancellation", async () => {
  const { p, r } = pending(1 << 20);
  r.write(search(1));
  await turns();
  r.gate(false);
  p.reads[0]?.resolve(REPLY);
  await turns();
  r.write(search(1));
  await turns();
  assert.equal(p.reads.length, 2);
  assert.equal(r.adapter.stats().live, 2);
  // The older request ends here. Its release must leave the peer ID with the newer one.
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1]);
  assert.deepEqual([r.adapter.stats().live, r.adapter.stats().ids], [1, 1]);
  r.write(search(1));
  await turns();
  assert.equal(p.reads.length, 2);
  assert.deepEqual(r.frames().at(-1), rpc(null, -32600));
  r.write(cancel(1));
  await turns();
  assert.equal(p.reads[1]?.signal.aborted, true);
  p.reads[1]?.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1, null]);
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

// A reply that waits behind another write has reached nobody: its ID is still unanswered (R:80, R:86).

test("duplicate while the first reply waits behind another write: refused and not tracked; the original is written once", async () => {
  const r = rig({ core: releaseCore(), highWaterMark: 1 << 20 });
  r.gate(false);
  r.write(modern("hold", "tools/list"));
  await turns();
  r.write(modern(7, "tools/list"));
  await turns();
  // "hold" is in the sink with its callback outstanding. Reply 7 is queued behind it.
  assert.deepEqual(r.frames().map((f) => f.id), ["hold"]);
  assert.deepEqual([r.inner.stats().queuedFrames, r.inner.stats().paused], [1, false]);
  assert.equal(r.adapter.stats().live, 2);
  // The number 7 is refused. The string "7" is a different request and is accepted.
  r.write(modern(7, "tools/list"), modern("7", "tools/list"));
  await turns();
  assert.equal(r.adapter.stats().refused, 1);
  assert.deepEqual([r.adapter.stats().live, r.adapter.stats().ids], [3, 3]);
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => [f.id, f.error?.code]), [["hold", undefined], [7, undefined], [null, -32600], ["7", undefined]]);
  assert.equal(r.inner.stats().framesDropped, 0);
  await r.done();
});

test("duplicate, then cancel, while the first reply waits behind another write: the queued original is withheld", async () => {
  const r = rig({ core: releaseCore(), highWaterMark: 1 << 20 });
  r.gate(false);
  r.write(modern("hold", "tools/list"));
  await turns();
  r.write(modern(7, "tools/list"));
  await turns();
  assert.equal(r.inner.stats().queuedFrames, 1);
  r.write(modern(7, "tools/list"), cancel(7));
  await turns();
  assert.equal(r.adapter.stats().refused, 1);
  assert.equal(r.inner.stats().framesDropped, 1);
  assert.deepEqual([r.adapter.stats().live, r.adapter.stats().ids], [1, 1]);
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => [f.id, f.error?.code]), [["hold", undefined], [null, -32600]]);
  await r.done();
});

test("duplicate tool call while the first reply is queued: no second read, and the cancellation withholds the queued reply", async () => {
  const { p, r } = pending(1 << 20);
  r.write(search(1), search(2));
  await turns();
  r.gate(false);
  p.reads[0]?.resolve(REPLY);
  await turns();
  p.reads[1]?.resolve(REPLY);
  await turns();
  assert.equal(r.inner.stats().queuedFrames, 1);
  r.write(search(2));
  await turns();
  assert.equal(p.reads.length, 2);
  r.write(cancel(2));
  await turns();
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => [f.id, f.error?.code]), [[1, undefined], [null, -32600]]);
  assert.equal(r.core.admission.active(), 0);
  assert.equal(r.adapter.stats().live, 0);
  await r.done();
});

test("ID reuse once a queued reply was handed to the sink: accepted, and the older write's end leaves the ID with the newer request", async () => {
  const { p, r } = pending(1 << 20);
  r.write(search(1), search(2));
  await turns();
  r.gate(false);
  p.reads[0]?.resolve(REPLY);
  await turns();
  p.reads[1]?.resolve(REPLY);
  await turns();
  assert.equal(r.inner.stats().queuedFrames, 1);
  // Write 1 completes. Reply 2 leaves the queue and is in the sink with its callback outstanding.
  r.step();
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1, 2]);
  assert.equal(r.inner.stats().queuedFrames, 0);
  r.write(search(2));
  await turns();
  assert.equal(p.reads.length, 3);
  assert.equal(r.adapter.stats().refused, 0);
  assert.equal(r.adapter.stats().live, 2);
  // The older request ends here.
  r.step();
  await turns();
  assert.deepEqual([r.adapter.stats().live, r.adapter.stats().ids], [1, 1]);
  r.write(search(2));
  await turns();
  assert.equal(p.reads.length, 3);
  assert.equal(r.adapter.stats().refused, 1);
  r.write(cancel(2));
  await turns();
  assert.equal(p.reads[2]?.signal.aborted, true);
  p.reads[2]?.resolve(REPLY);
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => [f.id, f.error?.code]), [[1, undefined], [2, undefined], [null, -32600]]);
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

test("a cancelled queued reply ahead does not delay the next one: refused while queued, reusable once handed over", async () => {
  const { p, r } = pending(1 << 20);
  r.write(search(1), search(2), search(3));
  await turns();
  r.gate(false);
  for (const x of p.reads) { x.resolve(REPLY); await turns(); }
  assert.equal(r.inner.stats().queuedFrames, 2);
  r.write(search(3));
  await turns();
  assert.equal(p.reads.length, 3);
  assert.equal(r.adapter.stats().refused, 1);
  // Reply 2 is dropped from the queue, ahead of reply 3.
  r.write(cancel(2));
  await turns();
  assert.equal(r.inner.stats().framesDropped, 1);
  r.write(search(3));
  await turns();
  assert.equal(p.reads.length, 3);
  assert.equal(r.adapter.stats().refused, 2);
  r.step();
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), [1, 3]);
  r.write(search(3));
  await turns();
  assert.equal(p.reads.length, 4);
  assert.equal(r.adapter.stats().refused, 2);
  r.write(cancel(3));
  await turns();
  assert.equal(p.reads[3]?.signal.aborted, true);
  p.reads[3]?.resolve(REPLY);
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => [f.id, f.error?.code]), [[1, undefined], [3, undefined], [null, -32600], [null, -32600]]);
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

test("a cancelled queued reply behind does not release the one ahead: its ID stays refused until it is handed over", async () => {
  const { p, r } = pending(1 << 20);
  r.write(search(1), search(2), search(3));
  await turns();
  r.gate(false);
  for (const x of p.reads) { x.resolve(REPLY); await turns(); }
  assert.equal(r.inner.stats().queuedFrames, 2);
  r.write(cancel(3));
  await turns();
  assert.equal(r.inner.stats().framesDropped, 1);
  r.write(search(2));
  await turns();
  assert.equal(p.reads.length, 3);
  assert.equal(r.adapter.stats().refused, 1);
  r.step();
  await turns();
  r.write(search(2));
  await turns();
  assert.equal(p.reads.length, 4);
  assert.equal(r.adapter.stats().refused, 1);
  p.reads[3]?.resolve(REPLY);
  r.gate(true);
  await turns();
  assert.deepEqual(r.frames().map((f) => [f.id, f.error?.code]), [[1, undefined], [2, undefined], [null, -32600], [2, undefined]]);
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

test("cancelled listings and unknown methods leave no entry behind; 1,000 rounds stay flat", async () => {
  const r = rig({ core: releaseCore() });
  for (let i = 0; i < 1000; i++) {
    r.write(modern(i, "tools/list"), cancel(i), modern(`x${String(i)}`, "no/such"), cancel(`x${String(i)}`));
    if (i % 50 === 49) await turns(2);
  }
  await turns();
  assert.equal(r.adapter.stats().live, 0);
  assert.equal(r.adapter.stats().ids, 0);
  assert.equal(r.adapter.stats().overloaded, 0);
  assert.deepEqual(r.errors, []);
  await r.done();
});

test("a cancellation aimed at initialize is ignored", async () => {
  const r = rig({ core: releaseCore() });
  r.write(initialize("i"), cancel("i"), INITIALIZED, legacy(1, "tools/list"));
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), ["i", 1]);
  await r.done();
});

test("legacy era: cancellation during pending work is silent too", async () => {
  const { p, r } = pending();
  r.write(initialize(), INITIALIZED, legacy(1, "tools/call", { name: SEARCH, arguments: query() }));
  await turns();
  r.write(cancel(1));
  await turns();
  assert.equal(p.reads[0]?.signal.aborted, true);
  p.reads[0]?.resolve(REPLY);
  await turns();
  assert.deepEqual(r.frames().map((f) => f.id), ["init"]);
  await r.done();
});

// ---- Unanswered-request ceiling ----

// The reader hands on at most 64 events per turn, then waits for a zero-delay timer on the injected clock.
const pump = async (r: Rig, n: number): Promise<void> => { for (let i = 0; i < n; i++) { r.clock.advance(1); await turns(2); } };
// Alternating number and string IDs, so that the type of a refused ID is checked as well.
const mixedId = (i: number): string | number => (i % 2 === 0 ? i : `s${String(i)}`);

function slow() {
  let go!: () => void;
  const r = rig({ core: releaseCore(), delayFactory: new Promise<void>((x) => { go = x; }) });
  return { r, go };
}

test("the ceiling is 64 unanswered requests, separate from the eight permits and below the writer's queue", () => {
  assert.equal(UNANSWERED_MAX, 64);
  assert.equal(LIMITS.maxConcurrentCalls, 8);
  assert.ok(UNANSWERED_MAX < STDIO_LIMITS.maxQueuedFrames);
});

test("boundary: 63 and 64 unanswered requests are all held; the 65th gets -32603 with its own typed ID", async () => {
  for (const count of [63, 64, 65, 66]) {
    const { r, go } = slow();
    r.write(...Array.from({ length: count }, (_, i) => capabilities(mixedId(i))));
    await pump(r, 6);
    const over = Math.max(0, count - UNANSWERED_MAX);
    assert.equal(r.adapter.stats().live, Math.min(count, UNANSWERED_MAX), String(count));
    assert.equal(r.adapter.stats().overloaded, over, String(count));
    // While the server is still opening, the only output is the refusal of what exceeded the ceiling.
    assert.deepEqual(r.frames(), Array.from({ length: over }, (_, i) => rpc(mixedId(UNANSWERED_MAX + i), -32603)), String(count));
    go();
    await pump(r, 10);
    assert.equal(r.frames().length, count);
    assert.equal(r.frames().filter((f) => f.result !== undefined).length, count - over);
    assert.equal(r.adapter.stats().live, 0);
    assert.deepEqual(r.ends, []);
    await r.done();
  }
});

test("overload does not run the refused call: no dispatch, permit, token or client call", async () => {
  const p = pendingClient();
  let go!: () => void;
  const r = rig({ core: (k) => core(p.client, k, ON), delayFactory: new Promise<void>((x) => { go = x; }) });
  r.write(...Array.from({ length: UNANSWERED_MAX }, (_, i) => capabilities(i)), search("over"));
  await pump(r, 6);
  assert.deepEqual(r.frames(), [rpc("over", -32603)]);
  go();
  await pump(r, 10);
  assert.equal(p.reads.length, 0);
  assert.equal(r.core.admission.active(), 0);
  assert.equal(r.frames().length, UNANSWERED_MAX + 1);
  await r.done();
});

test("capacity recovers: once replies are written, another 64 requests are accepted, round after round", async () => {
  const r = rig({ core: releaseCore() });
  for (let round = 0; round < 5; round++) {
    r.write(...Array.from({ length: UNANSWERED_MAX }, (_, i) => capabilities(`${String(round)}-${String(i)}`)));
    await pump(r, 8);
    assert.equal(r.adapter.stats().live, 0, String(round));
  }
  assert.equal(r.adapter.stats().overloaded, 0);
  assert.equal(r.frames().length, 5 * UNANSWERED_MAX);
  assert.equal(r.frames().every((f) => f.result !== undefined), true);
  await r.done();
});

test("a full table never keeps a cancellation or a notification out, and a cancellation frees its slot at once", async () => {
  const { r, go } = slow();
  r.write(...Array.from({ length: UNANSWERED_MAX }, (_, i) => capabilities(i)));
  await pump(r, 6);
  assert.equal(r.adapter.stats().live, UNANSWERED_MAX);
  r.write(capabilities("refused"), INITIALIZED, cancel(3), capabilities("accepted"), capabilities(4));
  await pump(r, 4);
  // One over the ceiling, then a slot freed by the cancellation and taken again; the duplicate stays null-ID -32600.
  assert.deepEqual(r.frames(), [rpc("refused", -32603), rpc(null, -32600)]);
  assert.equal(r.adapter.stats().live, UNANSWERED_MAX);
  assert.deepEqual([r.adapter.stats().overloaded, r.adapter.stats().refused], [1, 1]);
  go();
  await pump(r, 10);
  const answered = r.frames().filter((f) => f.result !== undefined).map((f) => f.id);
  assert.equal(answered.length, UNANSWERED_MAX);
  assert.equal(answered.includes(3), false);
  assert.equal(answered.includes("accepted"), true);
  await r.done();
});

test("initialize counts toward the ceiling, and requests arriving while it opens are bounded by it", async () => {
  const { r, go } = slow();
  r.write(initialize("i"), INITIALIZED, ...Array.from({ length: UNANSWERED_MAX }, (_, i) => legacy(i, "tools/list")));
  await pump(r, 6);
  assert.equal(r.adapter.stats().live, UNANSWERED_MAX);
  assert.deepEqual(r.frames(), [rpc(UNANSWERED_MAX - 1, -32603)]);
  go();
  await pump(r, 10);
  assert.equal(r.by("i")?.result.protocolVersion, "2025-11-25");
  assert.equal(r.frames().filter((f) => f.result !== undefined).length, UNANSWERED_MAX);
  await r.done();
});

test("flood: 300 requests are each answered or refused exactly once, the connection lives and output stays bounded", async () => {
  for (const method of ["tools/call", "tools/list"] as const) for (const ready of [false, true]) {
    let go: () => void = () => {};
    const delayFactory = ready ? undefined : new Promise<void>((x) => { go = x; });
    const r = rig({ core: releaseCore(), ...(delayFactory !== undefined && { delayFactory }) });
    r.write(...Array.from({ length: 300 }, (_, i) => modern(i, method, method === "tools/call" ? { name: CAPS } : {})));
    await pump(r, 12);
    go();
    await pump(r, 40);
    const label = `${method} ${ready ? "ready" : "slow"}`;
    const frames = r.frames();
    assert.deepEqual(r.ends, [], label);
    assert.equal(frames.length, 300, label);
    assert.equal(new Set(frames.map((f) => f.id)).size, 300, label);
    const answered = frames.filter((f) => f.result !== undefined).length;
    assert.equal(answered + r.adapter.stats().overloaded, 300, label);
    assert.ok(answered >= UNANSWERED_MAX, label);
    for (const f of frames) if (f.error !== undefined) assert.deepEqual(f.error, { code: -32603, message: "Internal error" }, label);
    // Overload replies pass through the same writer: its queue never came near the limit that ends a connection.
    assert.ok(r.inner.stats().peakQueuedFrames < STDIO_LIMITS.maxQueuedFrames, `${label} peak ${String(r.inner.stats().peakQueuedFrames)}`);
    assert.equal(r.adapter.stats().live, 0, label);
    await r.done();
  }
});

// ---- Intake deadline, permits and rate through the SDK ----

// A request held for `wait` ms between its arrival at the transport and its dispatch by the SDK (slow opening).
async function delayed(wait: number) {
  let go!: () => void;
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON), delayFactory: new Promise<void>((x) => { go = x; }) });
  r.write(search(1));
  await turns();
  r.clock.advance(wait);
  go();
  await turns();
  return { r, p };
}

test("intake deadline: 9,999 ms late is still dispatched and expires one millisecond later, at arrival + 10,000", async () => {
  const { r, p } = await delayed(9999);
  assert.equal(p.reads.length, 1);
  assert.equal(r.frames().length, 0);
  r.clock.advance(1);
  await turns();
  assert.deepEqual(outcome(r.by(1)), { kind: "transport", failure: "deadline_exceeded", retryable: true });
  assert.equal(r.by(1)?.result.structuredContent.remedy, "retry_later");
  assert.equal(p.reads[0]?.signal.aborted, true);
  // The live read keeps its permit until it stops.
  assert.equal(r.core.admission.active(), 1);
  p.reads[0]?.resolve(REPLY);
  await turns();
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

test("intake deadline: 10,000 ms late is refused without dispatch, token, timer or permit", async () => {
  const { r, p } = await delayed(10000);
  assert.equal(p.reads.length, 0);
  assert.equal(outcome(r.by(1)).failure, "deadline_exceeded");
  assert.equal(r.core.admission.active(), 0);
  assert.equal(r.clock.timers.size, 0);
  // The bucket is untouched.
  for (let i = 0; i < LIMITS.bucketCapacity; i++) assert.equal(r.core.admission.admitRead(r.clock.t), true, `token ${String(i)}`);
  await r.done();
});

test("intake deadline: a late local or blocked call is still answered normally", async () => {
  let go!: () => void;
  // Production blocks no read any more, so the blocked call needs a gate with resolve off.
  const f = fixtureClient(SEARCH_ONLY);
  const r = rig({ core: (k) => core(f.client, k, SEARCH_ONLY), delayFactory: new Promise<void>((x) => { go = x; }) });
  r.write(capabilities(1), modern(2, "tools/call", { name: RESOLVE, arguments: ref() }));
  await turns();
  r.clock.advance(20000);
  go();
  await turns();
  assert.equal(outcome(r.by(1)).kind, "capabilities");
  assert.equal(outcome(r.by(2)).reasonCode, "operation_disabled");
  assert.equal(f.io.sends, 0);
  await r.done();
});

test("intake deadline: a request received but held behind blocked output spends its budget there", async () => {
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON) });
  r.gate(false);
  // One chunk: the refusal blocks the output, and the request waits inside the transport with its arrival time.
  r.write("{bad", search(2));
  await turns();
  assert.equal(r.inner.stats().paused, true);
  r.clock.advance(10000);
  r.gate(true);
  await turns();
  assert.equal(p.reads.length, 0);
  assert.equal(outcome(r.by(2)).failure, "deadline_exceeded");
  await r.done();
});

test("limit: bytes still unread in the paused host stream have no arrival time yet, so that wait is not counted", async () => {
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON) });
  r.gate(false);
  r.write("{bad");
  await turns();
  r.write(search(2));
  await turns();
  r.clock.advance(10000);
  r.gate(true);
  await turns();
  assert.equal(p.reads.length, 1);
  p.reads[0]?.resolve(REPLY);
  await turns();
  await r.done();
});

test("cancellation beats an elapsed deadline when both are due before dispatch", async () => {
  let go!: () => void;
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON), delayFactory: new Promise<void>((x) => { go = x; }) });
  r.write(search(1), cancel(1));
  await turns();
  r.clock.advance(20000);
  go();
  await turns();
  assert.deepEqual(r.frames(), []);
  assert.equal(p.reads.length, 0);
  await r.done();
});

test("nine calls in one chunk: eight dispatched, the ninth busy at once, nothing queued to run later", async () => {
  const p = pendingClient();
  const r = rig({ core: (k) => core(p.client, k, ON) });
  r.write(...Array.from({ length: 9 }, (_, i) => search(i)));
  await turns();
  assert.equal(p.reads.length, 8);
  assert.deepEqual(r.frames().map((f) => [f.id, outcome(f).status]), [[8, "busy"]]);
  r.write(capabilities("l"), modern("t", "tools/list"));
  await turns();
  // Control traffic needs no permit; a local tool call does.
  assert.ok(r.by("t")?.result.tools);
  assert.equal(outcome(r.by("l")).status, "busy");
  for (const x of p.reads) x.resolve(REPLY);
  await turns();
  assert.equal(p.reads.length, 8);
  assert.equal(r.core.admission.active(), 0);
  await r.done();
});

async function sequential(r: Rig, n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    r.write(search(i));
    await turns(6);
    const o = outcome(r.frames().at(-1));
    out.push(String(o.status ?? o.kind));
  }
  return out;
}

test("rate: 30 reads, then rate_limited without I/O; refill at 0.5 per second", async () => {
  const f = fixtureClient({ testnet: true });
  const r = rig({ core: (k) => core(f.client, k, ON) });
  const out = await sequential(r, 31);
  assert.equal(out.filter((x) => x === "search_results").length, 30);
  assert.equal(out[30], "rate_limited");
  assert.equal(f.io.sends, 30);
  r.clock.advance(2000);
  assert.deepEqual(await sequential(r, 2), ["search_results", "rate_limited"]);
  await r.done();
});

test("an upstream 429 starts the 60 s cooldown through the SDK path", async () => {
  const f = fixtureClient({ testnet: true }, 429);
  const r = rig({ core: (k) => core(f.client, k, ON) });
  await sequential(r, 2);
  assert.equal(outcome(r.frames()[0]).failure, "rate_limited");
  assert.equal(outcome(r.frames()[1]).status, "rate_limited");
  assert.equal(f.io.sends, 1);
  r.clock.advance(60000);
  await sequential(r, 1);
  assert.equal(f.io.sends, 2);
  await r.done();
});
