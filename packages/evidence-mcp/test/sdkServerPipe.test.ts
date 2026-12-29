// Real pipes: one local child running test/fixtures/sdk-child.ts on this Node binary: the core, the stdio transport,
// the SDK adapter and the SDK's serveStdio composed on the child's own stdin and stdout. No shell, an empty
// environment, bounded time and output. Offline: the fixture's Evidence Client answers from a canned local reply.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { TOOLS } from "../src/tools.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/sdk-child.ts", import.meta.url));
const TIME_LIMIT_MS = 30000;
const OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;
const V = "1a111111-2222-4333-8444-55555555555f";
const LISTING = JSON.stringify(TOOLS.map(({ provisional: _provisional, ...wire }) => wire));
const [CAPS, SEARCH, RESOLVE, VERIFY, REPORT] = TOOLS.map((t) => t.name) as [string, string, string, string, string];

const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const modern = (id: unknown, method: string, params: object = {}) => ({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } });
const legacy = (id: unknown, method: string, params?: object) => ({ jsonrpc: "2.0", id, method, ...(params && { params }) });
const initialize = (id: unknown) => legacy(id, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "pipe", version: "0" } });
const INITIALIZED = { jsonrpc: "2.0", method: "notifications/initialized" };
const ref = (over: object = {}) => ({ type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V, ...over });
const query = (over: object = {}) => ({ type: "dataset", network: "testnet", q: "demo", ...over });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Frame = Record<string, any>;
interface Exit { code: number | null; signal: string | null; stderr: string; killed: boolean }

function launch(mode: "release" | "sim") {
  const child = spawn(process.execPath, [FIXTURE, mode], { env: {}, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let bytes = 0;
  let killed = false;
  const waiters: (() => void)[] = [];
  const kill = (): void => { killed = true; child.kill("SIGKILL"); };
  const timer = setTimeout(kill, TIME_LIMIT_MS);
  const collect = (list: Buffer[]) => (chunk: Buffer): void => {
    list.push(chunk);
    bytes += chunk.length;
    if (bytes > OUTPUT_LIMIT_BYTES) kill();
    for (const wake of waiters.splice(0)) wake();
  };
  child.stdout.on("data", collect(out));
  child.stderr.on("data", collect(err));
  child.stdin.on("error", () => {});
  const stdout = (): string => Buffer.concat(out).toString("utf8");
  const exit = new Promise<Exit>((resolve) => {
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      for (const wake of waiters.splice(0)) wake();
      resolve({ code, signal, stderr: Buffer.concat(err).toString("utf8"), killed });
    });
  });
  const lines = (): string[] => { const text = stdout(); return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").slice(0, -1); };
  return {
    child, exit, stdout, lines,
    frames: (): Frame[] => lines().map((l) => JSON.parse(l) as Frame),
    // Resolves once `count` complete lines arrived, or when the child has gone.
    async until(count: number): Promise<void> {
      while (lines().length < count && child.exitCode === null && !killed) {
        await new Promise<void>((resolve) => { waiters.push(resolve); });
      }
    },
    write(...messages: unknown[]): Promise<void> {
      const data = messages.map((m) => `${typeof m === "string" ? m : JSON.stringify(m)}\n`).join("");
      return new Promise((resolve) => { child.stdin.write(data, () => { resolve(); }); });
    },
  };
}

// Every stdout byte belongs to one complete JSON-RPC frame, and nothing a dependency printed reached either stream.
function assertPure(c: ReturnType<typeof launch>, e: Exit): void {
  assert.equal(e.killed, false, e.stderr);
  assert.equal(c.stdout().endsWith("\n") || c.stdout() === "", true);
  for (const l of c.lines()) assert.equal((JSON.parse(l) as Frame).jsonrpc, "2.0");
  assert.equal(/CONSOLE|SDK |SECRET|\/home\/|at [A-Za-z]/.test(e.stderr), false, e.stderr);
}
const byId = (frames: Frame[], id: unknown): Frame => {
  const f = frames.find((x) => x.id === id);
  assert.ok(f !== undefined, `no frame for ${String(id)}`);
  return f;
};

test("real pipes, current revision: direct calls without initialize; five tools, contracted outcomes, one client send for each valid read", async () => {
  const c = launch("release");
  await c.write(
    modern(1, "tools/list"), modern("1", "tools/call", { name: CAPS }), modern(3, "tools/call", { name: SEARCH, arguments: query() }),
    modern(4, "tools/call", { name: RESOLVE, arguments: ref({ network: "mainnet" }) }), modern(5, "tools/call", { name: VERIFY, arguments: ref() }),
    modern(6, "tools/call", { name: REPORT, arguments: ref() }), modern(7, "tools/call", { name: SEARCH, arguments: query({ SECRET_KEY: 1 }) }),
    modern(8, "tools/call", { name: "SECRET_TOOL" }), "{bad", modern(9, "SECRET/method"),
  );
  await c.until(10);
  c.child.stdin.end();
  const e = await c.exit;
  const f = c.frames();
  assert.equal(f.length, 10);
  assert.equal(JSON.stringify(byId(f, 1).result.tools), LISTING);
  assert.equal(byId(f, 1).result.resultType, "complete");
  const caps = byId(f, "1").result;
  assert.equal(caps.structuredContent.outcome.kind, "capabilities");
  assert.equal(caps.content[0].text, JSON.stringify(caps.structuredContent));
  assert.equal(caps.isError, false);
  assert.equal(byId(f, 3).result.structuredContent.outcome.kind, "search_results");
  assert.equal(byId(f, 3).result.isError, false);
  assert.equal(byId(f, 4).result.isError, false);
  assert.equal(byId(f, 4).result.structuredContent.outcome.kind, "publication_resolution");
  const { ref: resolved, publication, check } = byId(f, 4).result.structuredContent.outcome.observation;
  assert.deepEqual([resolved, publication.network, check], [ref({ network: "mainnet" }), "mainnet", "not_independently_checked"]);
  assert.equal(byId(f, 5).result.structuredContent.outcome.reasonCode, "operation_unsupported");
  assert.equal(byId(f, 6).result.structuredContent.outcome.reasonCode, "report_unavailable");
  for (const id of [5, 6, 7]) assert.equal(byId(f, id).result.isError, true);
  assert.deepEqual(byId(f, 7).result.structuredContent.outcome, { kind: "invalid_input", error: { code: "unknown_field", field: null } });
  assert.deepEqual(byId(f, 8).error, { code: -32602, message: "Invalid params" });
  assert.deepEqual(byId(f, null).error, { code: -32700, message: "Parse error" });
  assert.deepEqual(byId(f, 9).error, { code: -32601, message: "Method not found" });
  assert.equal(c.stdout().includes("SECRET"), false);
  assert.equal(e.code, 0);
  assert.match(e.stderr, /^END input_end sends=2 live=0 overloaded=0\n$/);
  assertPure(c, e);
});

test("real pipes, automatic path: discover first, then calls on the revision it names", async () => {
  const c = launch("release");
  await c.write(modern("d", "server/discover"));
  await c.until(1);
  const discovered = byId(c.frames(), "d").result;
  assert.deepEqual(discovered.capabilities, { tools: {} });
  assert.deepEqual(discovered.supportedVersions, ["2026-07-28"]);
  const meta = { ...META, "io.modelcontextprotocol/protocolVersion": discovered.supportedVersions[0] as string };
  await c.write({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: meta } }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { _meta: meta, name: CAPS } });
  await c.until(3);
  c.child.stdin.end();
  const e = await c.exit;
  assert.equal(JSON.stringify(byId(c.frames(), 1).result.tools), LISTING);
  assert.equal(byId(c.frames(), 2).result.structuredContent.outcome.kind, "capabilities");
  assert.equal(e.code, 0);
  assertPure(c, e);
});

test("real pipes, legacy 2025-11-25: initialize, list and calls without modern fields", async () => {
  const c = launch("release");
  await c.write(initialize("i"));
  await c.until(1);
  assert.deepEqual(byId(c.frames(), "i").result, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "vera-evidence-mcp", version: "0.0.0" } });
  await c.write(INITIALIZED, legacy(1, "tools/list"), legacy(2, "tools/call", { name: SEARCH, arguments: query() }), legacy(3, "ping"));
  await c.until(4);
  c.child.stdin.end();
  const e = await c.exit;
  const f = c.frames();
  assert.deepEqual(Object.keys(byId(f, 1).result), ["tools"]);
  assert.equal(JSON.stringify(byId(f, 1).result.tools), LISTING);
  assert.deepEqual(Object.keys(byId(f, 2).result).sort(), ["content", "isError", "structuredContent"]);
  assert.equal(byId(f, 2).result.structuredContent.outcome.kind, "search_results");
  assert.deepEqual(byId(f, 3).result, {});
  assert.equal(e.code, 0);
  assert.match(e.stderr, /^END input_end sends=1 /);
  assertPure(c, e);
});

test("real pipes, simulated qualification: a search and a resolve observation, one fixture send each, nothing leaked", async () => {
  const c = launch("sim");
  await c.write(modern(1, "tools/call", { name: SEARCH, arguments: query() }), modern(2, "tools/call", { name: RESOLVE, arguments: ref() }));
  await c.until(2);
  c.child.stdin.end();
  const e = await c.exit;
  const f = c.frames();
  assert.equal(byId(f, 1).result.structuredContent.outcome.kind, "search_results");
  assert.equal(byId(f, 2).result.structuredContent.outcome.kind, "publication_resolution");
  for (const id of [1, 2]) {
    assert.equal(byId(f, id).result.isError, false);
    assert.equal(byId(f, id).result.content[0].text, JSON.stringify(byId(f, id).result.structuredContent));
    assert.equal(byId(f, id).result.structuredContent.outcome.check ?? byId(f, id).result.structuredContent.outcome.observation.check, "not_independently_checked");
  }
  assert.equal(c.stdout().includes("LEAK_OWNER"), false);
  assert.equal(e.code, 0);
  assert.match(e.stderr, /^END input_end sends=2 /);
  assertPure(c, e);
});

test("real pipes: more than 64 coalesced requests are each answered or refused once, and the child still exits cleanly", async () => {
  const c = launch("release");
  await c.write(...Array.from({ length: 200 }, (_, i) => modern(i, "tools/call", { name: CAPS })));
  await c.until(200);
  c.child.stdin.end();
  const e = await c.exit;
  const f = c.frames();
  assert.equal(f.length, 200);
  assert.equal(new Set(f.map((x) => x.id)).size, 200);
  for (const x of f) {
    if (x.error !== undefined) assert.deepEqual(x.error, { code: -32603, message: "Internal error" });
    else assert.equal(x.result.structuredContent.outcome.kind, "capabilities");
  }
  assert.equal(e.code, 0);
  assert.match(e.stderr, /^END input_end sends=0 live=0 overloaded=[0-9]+\n$/);
  assertPure(c, e);
});

test("real pipes: the reader of stdout goes away while stdin stays open; the child still ends, with a fixed code", async () => {
  const c = launch("release");
  await c.write(initialize(1));
  await c.until(1);
  c.child.stdout.destroy();
  await c.write(legacy(2, "tools/list"));
  const e = await c.exit;
  assert.equal(e.killed, false);
  assert.equal(e.code, 3);
  // The transport's diagnostic, the SDK's error callback and the end all carry the same fixed code and nothing else.
  assert.match(e.stderr, /^VA (output_[a-z]+)\nSDK \1\nEND \1 sends=0 live=0 overloaded=0\n$/);
});
