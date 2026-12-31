// The executable itself: src/cli.ts as a real child process on real pipes. No shell, no inherited environment, bounded
// time and output, and only children started here are signalled. Offline. Release flags unless a test names a SIM_MODE,
// which swaps in fixtures/executable-child.ts for the production composition; src/cli.ts is the same file either way.
// The release flags allow search and resolve, so every child without a SIM_MODE has its name lookups refused, see NO_LOOKUPS.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { REFUSED_ENVIRONMENT, SHUTDOWN_SIGNALS } from "../src/lifecycle.ts";
import { LIMITS } from "../src/schemas.ts";
import { OBSERVATION_TOOLS } from "../src/tools.ts";
import { DESCRIPTIONS } from "./fixtures/descriptions.ts";
import { fakeNet, manualScheduler, tick } from "./fixtures/fakeNet.ts";
import "./fixtures/source-client.ts";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const CLI = at("../src/cli.ts");
const TIME_LIMIT_MS = 30000;
const OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;
const LISTING = JSON.stringify(OBSERVATION_TOOLS.map(({ provisional: _provisional, ...wire }) => wire));
const [CAPS, SEARCH, RESOLVE, VERIFY, REPORT] = OBSERVATION_TOOLS.map((t) => t.name) as [string, string, string, string, string];
const FORGED = { resolutionHandle: "A".repeat(43), mode: "publication_observation" };
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const modern = (id: unknown, method: string, params: object = {}) => ({ jsonrpc: "2.0", id, method, params: { ...params, _meta: META } });
const legacy = (id: unknown, method: string, params?: object) => ({ jsonrpc: "2.0", id, method, ...(params && { params }) });
const call = (id: unknown, name: string, args?: object) => modern(id, "tools/call", { name, ...(args && { arguments: args }) });
const ref = { type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: "1a111111-2222-4333-8444-55555555555f" };
const query = { type: "dataset", network: "testnet", q: "demo" };

// Preload for a child on release flags: each lookup is refused and named on stderr. The Explorer transport connects only
// to an address it has just looked up, so nothing leaves this machine, and an empty stderr shows that nothing tried to.
const NO_LOOKUPS = `data:text/javascript,${encodeURIComponent(`
import { Resolver } from "node:dns/promises";
for (const kind of ["resolve4", "resolve6"]) {
  Resolver.prototype[kind] = async (name) => {
    process.stderr.write("LOOKUP " + kind + " " + name + "\\n");
    throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  };
}`)}`;
const LOOKED_UP = "LOOKUP resolve4 explorer.veraanchor.com\nLOOKUP resolve6 explorer.veraanchor.com\n";
const UNREACHED = { kind: "transport", failure: "connection_failed", retryable: true };
const BAD_VERSION = { kind: "invalid_input", error: { code: "version_id_invalid", field: "datasetVersionId" } };
const UNKNOWN_FIELD = { kind: "invalid_input", error: { code: "unknown_field", field: null } };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Frame = Record<string, any>;
interface Options { readonly sim?: string; readonly args?: readonly string[]; readonly env?: Record<string, string>; readonly read?: boolean }

function launch(o: Options = {}) {
  const preload = ["--import", at("./fixtures/source-client.ts"), "--import", o.sim === undefined ? NO_LOOKUPS : at("./fixtures/executable-child.ts")];
  const child = spawn(process.execPath, [...preload, CLI, ...(o.args ?? [])], {
    env: { ...o.env, ...(o.sim !== undefined && { SIM_MODE: o.sim }) }, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  let out = "";
  let err = "";
  let bytes = 0;
  let killed = false;
  const waiters: (() => void)[] = [];
  const wake = (): void => { for (const w of waiters.splice(0)) w(); };
  const kill = (): void => { killed = true; child.kill("SIGKILL"); };
  const timer = setTimeout(kill, TIME_LIMIT_MS);
  const seen = (text: string): void => { bytes += text.length; if (bytes > OUTPUT_LIMIT_BYTES) kill(); wake(); };
  const read = (): void => { child.stdout.setEncoding("utf8").on("data", (t: string) => { out += t; seen(t); }); };
  if (o.read !== false) read();
  child.stderr.setEncoding("utf8").on("data", (t: string) => { err += t; seen(t); });
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.on("exit", (code, signal) => { clearTimeout(timer); if (o.read === false) child.stdout.destroy(); resolve({ code, signal }); wake(); });
  });
  const closed = new Promise<void>((resolve) => { child.on("close", () => { resolve(); }); });
  const gone = (): boolean => child.exitCode !== null || child.signalCode !== null;
  const lines = (): string[] => out.split("\n").slice(0, -1);
  async function wait(done: () => boolean): Promise<void> {
    while (!done() && !gone()) await new Promise<void>((resolve) => { waiters.push(resolve); });
  }
  return {
    child, read,
    write: (...messages: unknown[]): void => { child.stdin.write(messages.map((m) => `${typeof m === "string" ? m : JSON.stringify(m)}\n`).join("")); },
    frames: (count: number): Promise<void> => wait(() => lines().length >= count),
    stderr: (text: string): Promise<void> => wait(() => err.includes(text)),
    parsed: (): Frame[] => lines().map((l) => JSON.parse(l) as Frame),
    // The whole result, with what holds for every child: it ended by itself, by exit code and not by signal, and
    // stdout is complete JSON-RPC lines only.
    async end(): Promise<{ code: number | null; out: string; err: string; frames: Frame[] }> {
      const e = await exit;
      await closed;
      assert.equal(killed, false, `killed; stderr: ${err}`);
      assert.equal(e.signal, null);
      assert.equal(out === "" || out.endsWith("\n"), true, "an unfinished line on stdout");
      const frames = lines().map((l) => JSON.parse(l) as Frame);
      for (const f of frames) assert.equal(f.jsonrpc, "2.0");
      assert.equal(/SECRET|\/home\/|file:|node:|Error|\bat /.test(err), false, err);
      return { code: e.code, out, err, frames };
    },
  };
}
const byId = (frames: Frame[], id: unknown): Frame => {
  const f = frames.filter((x) => x.id === id);
  assert.equal(f.length, 1, `frames for ${String(id)}`);
  return f[0] as Frame;
};
const outcome = (f: Frame): Frame => f.result.structuredContent.outcome as Frame;

const parallel = { concurrency: 4 };

test("serving", parallel, async (t) => {
  await Promise.all([
    t.test("current revision: five tools in order, their release outcomes, no lookup and nothing on stderr, exit 0 at end of input", async () => {
      const c = launch();
      c.write(modern(1, "tools/list"), call(2, CAPS), call(3, RESOLVE, { ...ref, datasetVersionId: "latest" }), call(4, RESOLVE, { ...ref, network: "mainnet", datasetVersionId: "1" }), call(5, VERIFY, ref), call(6, REPORT, ref), call(7, VERIFY, FORGED));
      await c.frames(7);
      c.child.stdin.end();
      const e = await c.end();
      assert.equal(e.frames.length, 7);
      assert.equal(JSON.stringify(byId(e.frames, 1).result.tools), LISTING);
      assert.deepEqual(byId(e.frames, 1).result.tools.map((x: Frame) => x.description), DESCRIPTIONS);
      const caps = outcome(byId(e.frames, 2));
      const pkg = JSON.parse(readFileSync(at("../package.json"), "utf8")) as { version: string };
      assert.deepEqual(caps.server, { name: "vera-evidence-mcp", version: pkg.version });
      assert.deepEqual([caps.client.networks.testnet, caps.client.networks.mainnet], Array(2).fill({
        enabled: true, reasonCode: null, operations: { search: { supported: true, reasonCode: null }, resolve: { supported: true, reasonCode: null } },
      }));
      for (const id of [3, 4]) assert.deepEqual(outcome(byId(e.frames, id)), BAD_VERSION);
      // The executable's own configuration: observation on both networks, by handle only.
      assert.equal(caps.capabilitiesVersion, "va.evidence-mcp.capabilities.v5");
      assert.deepEqual(caps.observation.networks, { testnet: { supported: true, reasonCode: null }, mainnet: { supported: true, reasonCode: null } });
      assert.deepEqual(caps.tools.map((x: Frame) => x.state), ["available", "available", "available", "available", "unsupported"]);
      assert.deepEqual(outcome(byId(e.frames, 5)), UNKNOWN_FIELD);
      assert.equal(outcome(byId(e.frames, 6)).reasonCode, "report_unavailable");
      assert.deepEqual(outcome(byId(e.frames, 7)), { kind: "handle", status: "handle_expired" });
      assert.deepEqual([e.code, e.err], [0, ""]);
    }),
    ...["testnet", "mainnet"].flatMap((network) => ([["search", SEARCH, query], ["resolve", RESOLVE, ref]] as const).map(([word, tool, args]) => t.test(`release flags: a ${network} ${word} is dispatched, once, to Explorer's name`, async () => {
      const c = launch();
      c.write(call(1, tool, { ...args, network }));
      await c.frames(1);
      c.child.stdin.end();
      const e = await c.end();
      assert.deepEqual([outcome(byId(e.frames, 1)), byId(e.frames, 1).result.structuredContent.network], [UNREACHED, network]);
      assert.deepEqual([e.code, e.err], [0, LOOKED_UP]);
    }))),
    t.test("legacy revision through initialize", async () => {
      const c = launch();
      c.write(legacy(0, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } }));
      await c.frames(1);
      c.write({ jsonrpc: "2.0", method: "notifications/initialized" }, legacy(1, "tools/list"), legacy(2, "tools/call", { name: SEARCH, arguments: query }));
      await c.frames(3);
      c.child.stdin.end();
      const e = await c.end();
      assert.deepEqual(byId(e.frames, 0).result, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "vera-evidence-mcp", version: "0.1.2" } });
      assert.equal(JSON.stringify(byId(e.frames, 1).result.tools), LISTING);
      assert.deepEqual(byId(e.frames, 1).result.tools.map((x: Frame) => x.description), DESCRIPTIONS);
      assert.deepEqual(outcome(byId(e.frames, 2)), UNREACHED);
      assert.deepEqual([e.code, e.err], [0, LOOKED_UP]);
    }),
    t.test("malformed input is answered with fixed errors and reflected nowhere; the connection stays usable", async () => {
      const c = launch();
      c.write("{SECRET", "[]", `{"SECRET":"${"x".repeat(LIMITS.inboundBytes)}"}`, call(1, "SECRET_TOOL"), call(2, SEARCH, { ...query, SECRET: 1 }), modern(3, "SECRET/method"), call(4, CAPS));
      await c.frames(7);
      c.child.stdin.end();
      const e = await c.end();
      assert.deepEqual(e.frames.filter((f) => f.id === null).map((f) => f.error), [
        { code: -32700, message: "Parse error" }, { code: -32600, message: "Invalid request" }, { code: -32600, message: "Invalid request" },
      ]);
      assert.deepEqual(byId(e.frames, 1).error, { code: -32602, message: "Invalid params" });
      assert.deepEqual(outcome(byId(e.frames, 2)), { kind: "invalid_input", error: { code: "unknown_field", field: null } });
      assert.deepEqual(byId(e.frames, 3).error, { code: -32601, message: "Method not found" });
      assert.equal(outcome(byId(e.frames, 4)).kind, "capabilities");
      assert.equal(e.out.includes("SECRET"), false);
      assert.deepEqual([e.code, e.err], [0, ""]);
    }),
    t.test("SDK errors a peer provokes repeatedly: one fixed word on stderr, and it does not end the connection", async () => {
      const c = launch();
      const claim = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/list", params: { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "SECRET-9999" } } });
      c.write(...Array.from({ length: 20 }, (_, i) => claim(i)), modern("ok", "tools/list"));
      await c.frames(21);
      c.child.stdin.end();
      const e = await c.end();
      for (let i = 0; i < 20; i++) assert.equal(byId(e.frames, i).error.code, -32022);
      assert.equal(byId(e.frames, "ok").result.tools.length, 5);
      assert.equal(e.out.includes("SECRET"), false);
      assert.deepEqual([e.code, e.err], [0, "sdk_error\n"]);
    }),
    t.test("cancellation: the read is aborted, its reply withheld, and the connection stays usable", async () => {
      const c = launch({ sim: "reads" });
      c.write(call("c", SEARCH, query));
      await c.stderr("READ");
      c.write({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "c" } });
      await c.stderr("ABORTED");
      c.write(call("after", CAPS));
      await c.frames(1);
      c.child.stdin.end();
      const e = await c.end();
      assert.deepEqual(e.frames.map((f) => f.id), ["after"]);
      assert.deepEqual([e.code, e.err], [0, "READ\nABORTED\n"]);
    }),
  ]);
});

test("start-up", parallel, async (t) => {
  const refused = async (o: Options, line: string): Promise<void> => {
    const c = launch(o);
    c.write(modern(1, "tools/list"));
    const e = await c.end();
    assert.deepEqual([e.code, e.out, e.err], [2, "", line]);
  };
  await Promise.all([
    ...[["--help"], ["--qualify=testnet"], [""]].map((args) => t.test(`argument ${JSON.stringify(args[0])} is refused, exit 2`, () => refused({ args }, "arguments_unsupported\n"))),
    ...REFUSED_ENVIRONMENT.map((name) => t.test(`${name} is refused by presence, its value never shown, exit 2`, () => refused({ env: { [name]: name === "NODE_USE_ENV_PROXY" ? "0" : "" } }, "environment_refused\n"))),
    t.test("a certificate file named in the environment is not even looked for before the refusal", () => refused({ env: { NODE_EXTRA_CA_CERTS: "/SECRET/ca.crt" } }, "environment_refused\n")),
    t.test("a module that cannot be loaded: a fixed code without its path, exit 2", () => refused({ sim: "missing" }, "startup_failed\n")),
    t.test("a composition that throws: a fixed code without its text, exit 2", () => refused({ sim: "throws" }, "startup_failed\n")),
    t.test("a signal while modules are still loading ends with 0", async () => {
      const c = launch({ sim: "loading" });
      await c.stderr("LOADING");
      c.child.kill("SIGTERM");
      const e = await c.end();
      assert.deepEqual([e.code, e.out, e.err], [0, "", "LOADING\n"]);
    }),
  ]);
});

test("end of input and signals", parallel, async (t) => {
  await Promise.all([
    t.test("end of input without a message, and with an unfinished line: exit 0, no output", async () => {
      for (const text of ["", '{"jsonrpc":"2.0","id":1']) {
        const c = launch();
        c.child.stdin.end(text);
        const e = await c.end();
        assert.deepEqual([e.code, e.out, e.err], [0, "", ""]);
      }
    }),
    ...SHUTDOWN_SIGNALS.map((signal) => t.test(`${signal} while idle, with stdin still open: exit 0, not death by signal`, async () => {
      const c = launch();
      c.write(call(1, CAPS));
      await c.frames(1);
      c.child.kill(signal);
      const e = await c.end();
      assert.deepEqual([e.code, e.err, e.frames.length], [0, "", 1]);
    })),
    ...(["SIGINT", "SIGTERM"] as const).map((signal) => t.test(`${signal} with reads outstanding: all aborted, none answered, exit 0`, async () => {
      const c = launch({ sim: "reads" });
      c.write(call(1, SEARCH, query), call(2, RESOLVE, ref));
      await c.stderr("READ\nREAD");
      c.child.kill(signal);
      const e = await c.end();
      assert.deepEqual([e.code, e.out, e.err], [0, "", "READ\nREAD\nABORTED\nABORTED\n"]);
    })),
    t.test("end of input with a read outstanding: aborted, not answered, exit 0", async () => {
      const c = launch({ sim: "reads" });
      c.write(call(1, SEARCH, query));
      await c.stderr("READ");
      c.child.stdin.end();
      const e = await c.end();
      assert.deepEqual([e.code, e.out, e.err], [0, "", "READ\nABORTED\n"]);
    }),
    t.test("work that will not stop: repeated signals neither shorten nor restart the grace; its overrun is exit 1", async () => {
      const c = launch({ sim: "stuck" });
      c.write(call(1, SEARCH, query));
      await c.stderr("READ");
      const from = performance.now();
      c.child.kill("SIGTERM");
      const again = setInterval(() => { c.child.kill("SIGINT"); c.child.kill("SIGTERM"); }, 300);
      const e = await c.end().finally(() => { clearInterval(again); });
      const took = performance.now() - from;
      assert.ok(took >= LIMITS.shutdownGraceMs - 50 && took < LIMITS.shutdownGraceMs + 5000, String(took));
      assert.deepEqual([e.code, e.out, e.err], [1, "", "READ\nshutdown_timeout\n"]);
    }),
  ]);
});

test("output failures and faults", parallel, async (t) => {
  // Sixty listings exceed what the pipe and the paused reader hold, so writes are outstanding when the signal comes.
  const flood = Array.from({ length: 60 }, (_, i) => modern(i, "tools/list"));
  const blocked = async () => {
    const c = launch({ read: false });
    c.write(...flood);
    await new Promise((resolve) => { setTimeout(resolve, 2500); });
    assert.equal(c.child.exitCode, null);
    c.child.kill("SIGTERM");
    return c;
  };
  await Promise.all([
    t.test("the reader of stdout goes away while stdin stays open: output_epipe, exit 0", async () => {
      const c = launch();
      c.write(call(1, CAPS));
      await c.frames(1);
      c.child.stdout.destroy();
      c.write(call(2, CAPS));
      const e = await c.end();
      assert.deepEqual([e.code, e.err, e.frames.length], [0, "output_epipe\n", 1]);
    }),
    t.test("a signal while output is blocked and stays blocked: exit 1 when the grace is over", async () => {
      const c = await blocked();
      const e = await c.end();
      assert.deepEqual([e.code, e.err], [1, "shutdown_timeout\n"]);
    }),
    t.test("a signal while output is blocked, then read again: whole frames only, unsent ones dropped, exit 0", async () => {
      const c = await blocked();
      await new Promise((resolve) => { setTimeout(resolve, 300); });
      c.read();
      const e = await c.end();
      assert.ok(e.frames.length > 0 && e.frames.length < flood.length, String(e.frames.length));
      assert.deepEqual([e.code, e.err], [0, ""]);
    }),
    ...(["fault", "rejection"] as const).map((sim) => t.test(`an unhandled ${sim}: one fixed word, no text or stack, exit 1`, async () => {
      const c = launch({ sim });
      c.write(call(1, SEARCH, query));
      const e = await c.end();
      assert.deepEqual([e.code, e.out, e.err], [1, "", "READ\nfatal\n"]);
    })),
  ]);
});

test("production composition: identity pinned to the manifest, and nothing but a valid search, resolve or observation touches a clock, timer or the network", async () => {
  const { createProductionCore, SERVER_IDENTITY } = await import("../src/serve.ts");
  const pkg = JSON.parse(readFileSync(at("../package.json"), "utf8")) as { version: string; bin: Record<string, string> };
  assert.deepEqual(SERVER_IDENTITY, { name: "vera-evidence-mcp", version: pkg.version });
  assert.deepEqual(Object.keys(pkg.bin), [SERVER_IDENTITY.name]);
  // The clock, the timers and the random source fault: starting, and every call but a valid search, resolve or observation,
  // needs neither the client's receipt clock nor a timer nor a handle.
  const fault = (): never => { throw new Error("not expected"); };
  // So do Node's network parts: nothing is looked up or connected.
  const net = { resolver: fault, agent: fault, request: fault, rootCertificates: fault };
  const made = createProductionCore({ scheduler: { now: () => 0, set: fault, clear: fault }, utcNow: fault, net, randomBytes: fault });
  assert.ok(made.ok);
  for (const network of ["testnet", "mainnet"]) {
    for (const [tool, args, expected] of [
      [RESOLVE, { ...ref, network, datasetVersionId: "latest" }, BAD_VERSION],
      [RESOLVE, { ...ref, network: `${network} ` }, { kind: "invalid_input", error: { code: "network_invalid", field: "network" } }],
      [VERIFY, { ...ref, network }, UNKNOWN_FIELD],
      [VERIFY, { ...FORGED, network }, UNKNOWN_FIELD],
      [VERIFY, { ...FORGED, resolutionHandle: "demo" }, { kind: "invalid_input", error: { code: "handle_invalid", field: "resolutionHandle" } }],
      [REPORT, { ...ref, network }, { kind: "client", status: "unsupported", reasonCode: "report_unavailable", missing: ["native_observation_report_profile"] }],
      [SEARCH, { ...query, network, q: "" }, { kind: "invalid_input", error: { code: "query_length", field: "q" } }],
      [SEARCH, { ...query, network, limit: 21 }, { kind: "invalid_input", error: { code: "limit_invalid", field: "limit" } }],
      [SEARCH, { ...query, network: `${network} ` }, { kind: "invalid_input", error: { code: "network_invalid", field: "network" } }],
    ] as const) {
      const r = await made.core.call(tool, args);
      assert.ok(r.kind === "result");
      assert.deepEqual(r.result.structuredContent.outcome, expected);
    }
  }
});

test("production composition: a search reaches Explorer once, on the network it names, and answers for that network only", async () => {
  const { createProductionCore } = await import("../src/serve.ts");
  const row = (network: string) => ({
    hedera_network: network, dataset_key: "demo", dataset_id: "0d000000-0000-4000-8000-00000000000d", dataset_version_id: ref.datasetVersionId, visibility: "public",
    display_name: null, active_version: 1, is_disabled: false, deleted_at: null, owner_user_id: "SECRET_OWNER",
  });
  const start = () => {
    const f = fakeNet();
    const clock = manualScheduler();
    const made = createProductionCore({ net: f.net, scheduler: clock, utcNow: () => "2026-12-21T00:00:00.000Z", randomBytes: () => assert.fail("a handle") });
    assert.ok(made.ok);
    assert.deepEqual([f.log, clock.set_], [[], []]);
    const { core } = made;
    // One search, answered as `from` with these rows.
    const search = async (network: string, from: string, items: object[]) => {
      const result = core.call(SEARCH, { ...query, network });
      await tick();
      const x = f.calls.at(-1);
      assert.ok(x !== undefined);
      x.respond(200, { "content-type": "application/json", "x-hedera-network": from });
      x.data(Buffer.from(JSON.stringify({ network: from, items, count: items.length, nextCursor: null })));
      x.end();
      const r = await result;
      assert.ok(r.kind === "result");
      assert.equal(JSON.stringify(r.result).includes("SECRET"), false);
      assert.ok(f.idle() && clock.timers.size === 0);
      return r.result.structuredContent as Frame;
    };
    return { ...f, search };
  };
  for (const [network, other] of [["testnet", "mainnet"], ["mainnet", "testnet"]] as const) {
    const c = start();
    const found = await c.search(network, network, [row(network)]);
    assert.deepEqual([found.network, found.outcome.kind, found.outcome.network, found.outcome.check], [network, "search_results", network, "not_independently_checked"]);
    assert.deepEqual(found.outcome.candidates.map((x: Frame) => [x.ref, x.check]), [[{ ...ref, network }, "not_independently_checked"]]);
    const empty = await c.search(network, network, []);
    assert.deepEqual([empty.outcome.kind, empty.outcome.candidates], ["search_results", []]);
    const crossed = await c.search(network, other, [row(other)]);
    assert.deepEqual([crossed.network, crossed.outcome.status, crossed.outcome.reasonCode], [network, "conflict", "network_header_mismatch"]);
    assert.deepEqual(c.calls.map((x) => [x.options.host, x.options.port, x.options.path]),
      Array(3).fill(["explorer.veraanchor.com", 443, `/v1/datasets?network=${network}&q=demo&visibility=public&limit=10`]));
  }
});

test("production composition: search, resolve of the reference it returned, observation of what that resolved, each one GET on its own network; a disabled or superseded version gives no facts and no handle", async () => {
  const { createProductionCore } = await import("../src/serve.ts");
  const D = "0d000000-0000-4000-8000-00000000000d";
  const NEXT = "2b222222-2222-4333-8444-55555555555f";
  const row = (network: string) => ({
    hedera_network: network, dataset_key: "demo", dataset_id: D, dataset_version_id: ref.datasetVersionId, visibility: "public",
    display_name: null, active_version: 1, is_disabled: false, deleted_at: null, owner_user_id: "SECRET_OWNER",
  });
  const detail = (network: string, over: object = {}) => ({
    hedera_network: network, dataset_key: "demo", dataset_id: D, dataset_version_id: ref.datasetVersionId, visibility: "public", display_name: null, version: 1,
    dataset_fingerprint: "a".repeat(128), manifest_hash: null, is_disabled: false, publication_version_visibility: "public",
    publication_version_topic_id: "0.0.7101", publication_version_sequence_number: "4101", publication_version_message_id: "4101@0.0.7101",
    publication_version_transaction_id: null, publication_dataset_visibility: "public", publication_dataset_topic_id: "0.0.7303",
    publication_dataset_sequence_number: "4303", publication_dataset_message_id: "4303@0.0.7303", publication_dataset_transaction_id: null,
    owner_user_id: "SECRET_OWNER", matrix_path: "/SECRET/PATH", ...over,
  });
  const f = fakeNet();
  const clock = manualScheduler();
  let drawn = 0;
  const randomBytes = (n: number): Uint8Array => { drawn++; return Uint8Array.from({ length: n }, (_, i) => (drawn * 131 + i * 17) & 255); };
  const made = createProductionCore({ net: f.net, scheduler: clock, utcNow: () => "2026-12-21T00:00:00.000Z", randomBytes });
  assert.ok(made.ok);
  const { core } = made;
  const MIRRORS = { testnet: "testnet.mirrornode.hedera.com", mainnet: "mainnet-public.mirrornode.hedera.com" };
  // One read, answered with this body, sent as `from`.
  const read = async (tool: string, args: object, from: string, body: object) => {
    const sent = f.calls.length;
    const result = core.call(tool, args);
    for (let i = 0; i < 10 && f.calls.length === sent; i++) await tick();
    assert.equal(f.calls.length, sent + 1);
    const x = f.calls[sent];
    assert.ok(x !== undefined);
    x.respond(200, { "content-type": "application/json", "x-hedera-network": from });
    x.data(Buffer.from(JSON.stringify(body)));
    x.end();
    const r = await result;
    assert.ok(r.kind === "result");
    assert.equal(JSON.stringify(r.result).includes("SECRET"), false);
    assert.ok(f.idle() && clock.timers.size === 0);
    return r.result.structuredContent as Frame;
  };
  const asked: [string, string][] = [];
  for (const [network, other] of [["testnet", "mainnet"], ["mainnet", "testnet"]] as const) {
    const found = await read(SEARCH, { ...query, network }, network, { network, items: [row(network)], count: 1, nextCursor: null });
    const chosen = found.outcome.candidates[0].ref as Frame;
    assert.deepEqual(chosen, { ...ref, network });
    const resolved = await read(RESOLVE, chosen, network, detail(network));
    assert.deepEqual([resolved.network, resolved.outcome.kind], [network, "publication_resolution"]);
    const { ref: named, publication, check } = resolved.outcome.observation;
    assert.deepEqual([named, publication.network, publication.entityId, check], [chosen, network, chosen.datasetVersionId, "not_independently_checked"]);
    // The handle leads to the one message that resolution named, on this network's Mirror. Explorer is not asked again.
    const message = { topic_id: "0.0.7101", sequence_number: 4101, consensus_timestamp: "1700000000.123456789", message: "YWJj", chunk_info: null, running_hash: "SECRET" };
    const handle = resolved.outcome.resolutionHandle as string;
    const seen = await read(VERIFY, { resolutionHandle: handle, mode: "publication_observation" }, network, message);
    assert.deepEqual([seen.network, seen.outcome.kind, seen.outcome.ref, seen.outcome.explorer.check], [network, "publication_observation", chosen, "not_independently_checked"]);
    assert.deepEqual([seen.outcome.mirror.status, seen.outcome.mirror.observation.network, seen.outcome.mirror.observation.sequenceNumber], ["resolved", network, 4101]);
    // The same reference is no way to an observation, and there is no report: no request.
    const sent = f.log.length;
    for (const [tool, expected] of [[VERIFY, UNKNOWN_FIELD], [REPORT, { kind: "client", status: "unsupported", reasonCode: "report_unavailable", missing: ["native_observation_report_profile"] }]] as const) {
      const r = await core.call(tool, chosen);
      assert.deepEqual(r.kind === "result" && r.result.structuredContent.outcome, expected);
    }
    assert.equal(f.log.length, sent);
    const refused = async (from: string, body: object, outcome: object, remedy: string): Promise<void> => {
      assert.deepEqual(await read(RESOLVE, chosen, from, body), { schemaVersion: "va.evidence-mcp.result.v2", tool: RESOLVE, network, outcome, remedy });
    };
    await refused(network, detail(network, { is_disabled: true }), { kind: "client", status: "denied", reasonCode: "public_scope_denied", missing: [] }, "none");
    await refused(network, detail(network, { dataset_version_id: NEXT, version: 2 }), { kind: "client", status: "stale_reference", reasonCode: "active_version_changed", missing: [] }, "select_again");
    await refused(other, detail(other), { kind: "source", source: "explorer", layer: "client_gate", status: "conflict", reasonCode: "network_header_mismatch" }, "none");
    const E = "explorer.veraanchor.com";
    const again = `/v1/datasets/demo?network=${network}`;
    asked.push([E, `/v1/datasets?network=${network}&q=demo&visibility=public&limit=10`], [E, again], [MIRRORS[network], "/api/v1/topics/0.0.7101/messages/4101"], [E, again], [E, again], [E, again]);
  }
  assert.deepEqual(f.calls.map((x) => [x.options.host, x.options.port, x.options.path]), asked.map(([host, path]) => [host, 443, path]));
  // One handle for each resolution, and none for a refusal.
  assert.equal(drawn, 2);
});
