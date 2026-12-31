// examples/recheck-citation.mjs as a recipient runs it: a real process, given an installation folder and a file. Offline.
// The installation is a temporary folder laid out as npm lays it out. Its client is this repository's source and its server
// is the canned one in fixtures/recheck-server.ts, except in the last test, which starts src/cli.ts with lookups refused.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Answer, Script } from "./fixtures/recheck-server.ts";

const url = (path: string): string => new URL(path, import.meta.url).href;
const at = (path: string): string => fileURLToPath(url(path));
const EXAMPLE = at("../examples/recheck-citation.mjs");
const CITATION = at("../examples/evidence-reference.json");
const RESOLVE = "vera.resolve_public_evidence";
const OBSERVE = "vera.verify_public_evidence";
const HANDLE = "SECRET-HANDLE".padEnd(43, "_");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
const ref = JSON.parse(readFileSync(CITATION, "utf8")) as { type: string; network: string; datasetKey: string; datasetVersionId: string };

const root = mkdtempSync(join(tmpdir(), "recheck-example-"));
after(() => { rmSync(root, { recursive: true, force: true }); });

// ---- Synthetic outcomes, in the shapes of the v2 contract. The values are placeholders. ----

const publication = { network: "mainnet", entityKind: "dataset_version", entityId: ref.datasetVersionId, topicId: "0.0.7101", sequenceNumber: 4101, messageId: "4101@0.0.7101", transactionId: null };
const facts = { datasetId: "0d000000-0000-4000-8000-00000000000d", version: 1, datasetFingerprint: "a".repeat(128), manifestHash: null, publication };
const resolution = (over: object = {}, cited: object = ref) => ({
  kind: "publication_resolution",
  observation: { kind: "publication_observation", source: "explorer", mode: "active_version_snapshot", ref: cited, ...facts, check: "not_independently_checked", uncheckedClaims: ["dataset_verification"], limitations: ["explorer_claims_only"] },
  resolutionHandle: HANDLE, ...over,
});
const seen = { network: "mainnet", topicId: "0.0.7101", sequenceNumber: 4101, consensusTimestamp: "1700000000.123456789", messageSha3_512: "b".repeat(128), messageBytes: 3, transaction: null };
const observation = (mirror: object, cited: object = ref) => ({
  kind: "publication_observation", mode: "publication_observation", ref: cited,
  explorer: { source: "explorer", status: "resolved", reasonCode: null, receivedAt: "2026-12-31T00:00:00.000Z", check: "not_independently_checked", observation: facts },
  mirror: { source: "mirror", receivedAt: "2026-12-31T00:00:01.000Z", ...mirror },
  checkedClaims: ["explorer_key_network"], uncheckedClaims: ["dataset_verification"], limitations: ["mirror_locator_only"],
});
const RESOLVED = resolution();
const OBSERVED = observation({ status: "resolved", reasonCode: null, observation: seen });
const client = (status: string, reasonCode: string) => ({ kind: "client", status, reasonCode, missing: [] });
const source = (status: string, reasonCode: string) => ({ kind: "source", source: "explorer", layer: "client_gate", status, reasonCode });
const NOT_FOUND = source("not_found", "active_manifest_not_found");
const says = (...outcomes: object[]): Answer[] => outcomes.map((outcome) => ({ outcome }));
const mirrored = (over: object): object => observation({ status: "resolved", reasonCode: null, observation: { ...seen, ...over } });
// The same envelope in a reply written out here, with other members beside its result when `more` names them.
const reply = (tool: string, outcome: object, isError: boolean, more = ""): Answer => ({
  raw: `{"jsonrpc":"2.0","id":$ID,${more}"result":${JSON.stringify({
    structuredContent: { schemaVersion: "va.evidence-mcp.result.v2", tool, network: "mainnet", outcome, remedy: "none" }, content: [], isError,
  })}}\n`,
});
const flagged = (tool: string, outcome: object): Answer => reply(tool, outcome, true);

// ---- One run ----

let count = 0;
function install(script: Omit<Script, "log">, cli?: string): { server: string; log: string; dir: string } {
  const dir = join(root, String(count++));
  const scope = join(dir, "node_modules/@veraanchor");
  const log = join(dir, "log");
  mkdirSync(join(scope, "evidence-client/dist"), { recursive: true });
  mkdirSync(join(scope, "evidence-mcp/dist"), { recursive: true });
  writeFileSync(join(scope, "evidence-client/package.json"), readFileSync(at("../../evidence-client/package.json")));
  writeFileSync(join(scope, "evidence-client/dist/index.js"), `export * from ${JSON.stringify(url("../../evidence-client/src/index.ts"))};\n`);
  writeFileSync(join(scope, "evidence-mcp/package.json"), readFileSync(at("../package.json")));
  const server = join(scope, "evidence-mcp/dist/cli.js");
  writeFileSync(server, cli ?? `import { serve } from ${JSON.stringify(url("./fixtures/recheck-server.ts"))};\nserve(${JSON.stringify({ ...script, log })});\n`);
  return { server, log, dir };
}

interface Run { code: number | null; report: Json; out: string; err: string; sent: Json[]; started: Json[] }
async function run(args: readonly string[], log: string, env: Record<string, string> = {}): Promise<Run> {
  const child = spawn(process.execPath, [EXAMPLE, ...args], { env, shell: false, stdio: ["ignore", "pipe", "pipe"], timeout: 45000, killSignal: "SIGKILL" });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (t: string) => { out += t; });
  child.stderr.setEncoding("utf8").on("data", (t: string) => { err += t; });
  const code = await new Promise<number | null>((resolve) => { child.on("close", resolve); });
  // For every run: one JSON line on stdout, and no handle, path or server text anywhere.
  assert.match(out, /^\{.*\}\n$/, err);
  assert.equal(/SECRET|recheck-example-|\/home\/|file:/.test(out + err), false, out + err);
  const report = JSON.parse(out) as Json;
  assert.deepEqual(Object.keys(report), ["result", "reference", "resolve", "observe", "error"]);
  return { code, report, out, err, ...readLog(log) };
}
function readLog(log: string): { sent: Json[]; started: Json[] } {
  const entries = existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as Json) : [];
  const started = entries.filter((e) => "pid" in e);
  for (const { pid } of started) assert.throws(() => process.kill(pid as number, 0), { code: "ESRCH" }, "the server is still running");
  return { started, sent: entries.filter((e) => "message" in e).map((e) => e.message as Json) };
}
const replay = async (answers: readonly Answer[], more: Partial<Script> = {}, citation = CITATION): Promise<Run> => {
  const { server, log } = install({ ...more, answers });
  return run([server, citation], log);
};
const calls = (r: Run): unknown[] => r.sent.filter((m) => m.method === "tools/call").map((m) => m.params);

const parallel = { concurrency: 4 };

test("an exact citation: resolved and observed in one process, the reference unchanged, exit 0", async () => {
  const r = await replay(says(RESOLVED, OBSERVED));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.started.length, 1);
  // The whole conversation: the handshake, one resolve with the file's four fields, one observation with that handle.
  assert.deepEqual(r.sent.map((m) => m.method), ["initialize", "notifications/initialized", "tools/call", "tools/call"]);
  assert.deepEqual(calls(r), [
    { name: RESOLVE, arguments: ref },
    { name: OBSERVE, arguments: { resolutionHandle: HANDLE, mode: "publication_observation" } },
  ]);
  const { resolutionHandle: _handle, ...outcome } = RESOLVED;
  const envelope = { schemaVersion: "va.evidence-mcp.result.v2", network: "mainnet", remedy: "none" };
  assert.deepEqual(r.report, {
    result: "observed", reference: ref, resolve: { ...envelope, tool: RESOLVE, outcome }, observe: { ...envelope, tool: OBSERVE, outcome: OBSERVED }, error: null,
  });
  assert.equal(r.err, "observed\n");
  assert.equal((await replay(says(RESOLVED, OBSERVED))).out, r.out, "the same answers give the same bytes");
});

test("a publication that names its transaction is observed too, though the Mirror's block writes the ID in its own form", async () => {
  const named = { ...facts, publication: { ...publication, transactionId: "0.0.7001-1700000000-5" } };
  const outcome = observation({ status: "resolved", reasonCode: null, observation: { ...seen, transaction: { transactionId: "0.0.7001@1700000000.000000005", consensusTimestamp: null } } });
  const r = await replay(says(
    resolution({ observation: { ...RESOLVED.observation, ...named } }), { ...outcome, explorer: { ...outcome.explorer, observation: named } },
  ));
  assert.deepEqual([r.code, r.report.result, r.report.error], [0, "observed", null], r.err);
});

test("the example file is the README's citation", () => {
  const block = /```json\n(\{\n {2}"type": "dataset",[^`]*)```/.exec(readFileSync(at("../README.md"), "utf8"));
  assert.equal(block?.[1], readFileSync(CITATION, "utf8"));
});

test("identifiers are passed on as written, whatever their case or network", async () => {
  const cited = { datasetVersionId: "1a111111-2222-4333-8444-55555555555f", datasetKey: "Demo_Key.V1:a-B", network: "testnet", type: "dataset" };
  const { server, log, dir } = install({ answers: says(NOT_FOUND) });
  const file = join(dir, "citation.json");
  writeFileSync(file, JSON.stringify(cited));
  const r = await run([server, file], log);
  assert.deepEqual([r.code, calls(r)], [2, [{ name: RESOLVE, arguments: cited }]]);
});

test("a mistyped key (4ff7 to 4ff5): not_found, exit 2, no facts and nothing tried in its place", async () => {
  const { server, log, dir } = install({ answers: says(NOT_FOUND) });
  const mistyped = { ...ref, datasetKey: ref.datasetKey.replace("4ff7", "4ff5") };
  assert.notEqual(mistyped.datasetKey, ref.datasetKey);
  const file = join(dir, "citation.json");
  writeFileSync(file, JSON.stringify(mistyped));
  const r = await run([server, file], log);
  assert.deepEqual([r.code, r.report.result, r.report.reference, r.report.resolve.outcome, r.report.observe], [2, "not_confirmed", mistyped, NOT_FOUND, null]);
  assert.deepEqual(calls(r), [{ name: RESOLVE, arguments: mistyped }]);
  assert.match(r.err, /character by character/);
});

test("answers to the resolve: each keeps its own outcome, and only a resolution leads to an observation", parallel, async (t) => {
  const rows: [string, object, number][] = [
    ["stale", client("stale_reference", "active_version_changed"), 2],
    ["incomplete", client("incomplete", "version_publication_unavailable"), 2],
    ["not public", client("denied", "public_scope_denied"), 2],
    ["source conflict", source("conflict", "dataset_key_mismatch"), 2],
    ["operation off", client("denied", "operation_disabled"), 70],
    ["source unavailable", source("unavailable", "response_invalid"), 70],
    ["transport", { kind: "transport", failure: "connection_failed", retryable: true }, 70],
    ["server busy", { kind: "server", status: "busy", retryable: true }, 70],
    ["refused argument", { kind: "invalid_input", error: { code: "key_invalid", field: "datasetKey" } }, 70],
    ["unknown kind", { kind: "verified" }, 70],
  ];
  await Promise.all(rows.map(([name, outcome, code]) => t.test(name, async () => {
    const r = await replay(says(outcome));
    assert.deepEqual([r.code, r.report.result], [code, code === 2 ? "not_confirmed" : "not_established"]);
    assert.deepEqual([r.report.resolve.outcome, r.report.observe, r.report.error], [outcome, null, null]);
    assert.deepEqual(calls(r), [{ name: RESOLVE, arguments: ref }]);
  })));
});

test("a refusal keeps its meaning when it is flagged as an error, as the server flags a stale reference", async () => {
  const stale = client("stale_reference", "active_version_changed");
  const r = await replay([flagged(RESOLVE, stale)]);
  assert.deepEqual([r.code, r.report.result, r.report.resolve.outcome, r.report.error], [2, "not_confirmed", stale, null]);
});

test("answers to the observation: each keeps its own outcome, and nothing is asked again", parallel, async (t) => {
  const mirror = (status: string, reasonCode: string) => observation({ status, reasonCode, observation: null });
  const rows: [string, object, number][] = [
    ["mirror conflict", mirror("conflict", "MIRROR_MESSAGE_SCOPE_MISMATCH"), 2],
    ["mirror invalid", mirror("invalid", "X"), 2],
    ["mirror unavailable", mirror("unavailable", "MIRROR_HTTP_UNAVAILABLE"), 70],
    ["message not found", mirror("unavailable", "MIRROR_MESSAGE_NOT_FOUND"), 70],
    ["unknown mirror status", mirror("verified", "X"), 70],
    ["expired handle", { kind: "handle", status: "handle_expired" }, 70],
    ["observer stopped", { kind: "observer", status: "stopped", reasonCode: "verifier_failed", retryable: false }, 70],
    ["deadline", { kind: "transport", failure: "deadline_exceeded", retryable: true }, 70],
  ];
  await Promise.all(rows.map(([name, outcome, code]) => t.test(name, async () => {
    const r = await replay(says(RESOLVED, outcome));
    assert.deepEqual([r.code, r.report.result], [code, code === 2 ? "not_confirmed" : "not_established"]);
    assert.deepEqual([r.report.observe.outcome, r.report.error], [outcome, null]);
    assert.equal(calls(r).length, 2);
  })));
});

test("a server that answers wrongly, or not at all: exit 70 by a fixed code, never a success", parallel, async (t) => {
  const other = { ...ref, datasetVersionId: "00000000-0000-4000-8000-000000000000" };
  const rows: [string, string, Answer[], Partial<Script>?][] = [
    ["another version resolved", "reference_mismatch", says(resolution({}, other))],
    ["another version observed", "reference_mismatch", says(RESOLVED, observation({ status: "resolved", reasonCode: null, observation: seen }, other))],
    ["no handle", "handle_unavailable", says(resolution({ resolutionHandle: null }))],
    ["handle of another form", "handle_unavailable", says(resolution({ resolutionHandle: "SECRET" }))],
    ["resolved without a message", "reply_invalid", says(RESOLVED, observation({ status: "resolved", reasonCode: null, observation: null }))],
    ["an empty message", "reply_invalid", says(RESOLVED, observation({ status: "resolved", reasonCode: null, observation: {} }))],
    ["a message without its digest", "reply_invalid", says(RESOLVED, mirrored({ messageSha3_512: undefined }))],
    ["another sequence number", "reply_invalid", says(RESOLVED, mirrored({ sequenceNumber: 4102 }))],
    ["another topic", "reply_invalid", says(RESOLVED, mirrored({ topicId: "0.0.7102" }))],
    ["another network", "reply_invalid", says(RESOLVED, mirrored({ network: "testnet" }))],
    // Explorer and Mirror agree with each other here, but not with what was resolved.
    ["another publication than the one resolved", "reply_invalid", says(resolution({
      observation: { ...RESOLVED.observation, publication: { ...publication, sequenceNumber: 4102, messageId: "4102@0.0.7101" } },
    }), OBSERVED)],
    ["a resolution flagged as an error", "reply_invalid", [flagged(RESOLVE, RESOLVED), ...says(OBSERVED)]],
    ["an observation flagged as an error", "reply_invalid", [...says(RESOLVED), flagged(OBSERVE, OBSERVED)]],
    ["earlier contract", "contract_unsupported", [{ outcome: RESOLVED, envelope: { schemaVersion: "va.evidence-mcp.result.v1" } }]],
    ["another tool's answer", "reply_invalid", [{ outcome: RESOLVED, envelope: { tool: OBSERVE } }]],
    ["another protocol", "contract_unsupported", [], { protocol: "2024-11-05" }],
    ["not JSON", "reply_invalid", [{ raw: "SECRET\n" }]],
    ["duplicate member", "reply_invalid", [{ raw: '{"jsonrpc":"2.0","id":$ID,"result":{},"result":{}}\n' }]],
    ["another request's ID", "reply_invalid", [{ raw: '{"jsonrpc":"2.0","id":99,"result":{}}\n' }]],
    ["protocol error", "reply_invalid", [{ raw: '{"jsonrpc":"2.0","id":$ID,"error":{"code":-32603,"message":"SECRET"}}\n' }]],
    ["no structured content", "contract_unsupported", [{ raw: '{"jsonrpc":"2.0","id":$ID,"result":{"content":[]}}\n' }]],
    ["exit before the resolve", "server_ended", [{ fault: "exit" }]],
    ["exit before the observation", "server_ended", [...says(RESOLVED), { fault: "exit" }]],
    ["endless output", "server_output_too_large", [{ fault: "flood" }]],
    ["start refused", "server_ended", [], { refuse: "environment_refused\nError at /home/SECRET\n" }],
  ];
  await Promise.all(rows.map(([name, code, answers, more]) => t.test(name, async () => {
    const r = await replay(answers, more);
    assert.deepEqual([r.code, r.report.result, r.report.error], [70, "not_established", { code, field: null }]);
    assert.equal(r.started.length, 1);
    if (more?.refuse !== undefined) assert.match(r.err, /^server: environment_refused\n/);
  })));
});

test("a reply with both a result and an error is refused, whatever the error's value", async () => {
  const observed = async (more: string): Promise<unknown[]> => {
    const r = await replay([...says(RESOLVED), reply(OBSERVE, OBSERVED, false, more)]);
    return [r.code, r.report.result, r.report.observe === null, r.report.error];
  };
  assert.deepEqual(await observed(""), [0, "observed", false, null], "the same reply without an error is a success");
  for (const error of ['{"code":-32603,"message":"SECRET"}', "null", "false"]) {
    assert.deepEqual(await observed(`"error":${error},`), [70, "not_established", true, { code: "reply_invalid", field: null }], error);
  }
});

test("time: a server that never answers is ended at the limit, and one that will not stop after its answer is killed", parallel, async (t) => {
  await Promise.all([
    t.test("no answer", async () => {
      const { server, log } = install({ answers: [{ fault: "hang" }], stubborn: true });
      const { recheckCitation } = await import(url("../examples/recheck-citation.mjs")) as { recheckCitation: (server: string, file: string, limitMs: number) => Promise<Json> };
      const from = performance.now();
      const report = await recheckCitation(server, CITATION, 1500);
      assert.ok(performance.now() - from < 10000);
      assert.deepEqual([report.result, report.error], ["not_established", { code: "time_limit", field: null }]);
      assert.equal(readLog(log).started.length, 1);
    }),
    t.test("no stop", async () => {
      const r = await replay(says(RESOLVED, OBSERVED), { stubborn: true });
      assert.deepEqual([r.code, r.report.result, r.started.length], [0, "observed", 1]);
    }),
  ]);
});

test("a file that is not exactly one reference: exit 64, no server started", parallel, async (t) => {
  const text = JSON.stringify(ref);
  const rows: [string, string | Buffer, string, string | null][] = [
    ["empty", "", "json_invalid", null],
    ["not JSON", "SECRET", "json_invalid", null],
    ["duplicate field", text.replace("{", '{"network":"testnet",'), "json_invalid", null],
    ["byte order mark", `\ufeff${text}`, "encoding_invalid", null],
    ["not UTF-8", Buffer.concat([Buffer.from(text), Buffer.from([0xff])]), "encoding_invalid", null],
    ["a list", `[${text}]`, "input_not_object", null],
    ["extra field", JSON.stringify({ ...ref, SECRET: 1 }), "unknown_field", null],
    ["a handle", JSON.stringify({ ...ref, resolutionHandle: HANDLE }), "unknown_field", null],
    ["missing version", JSON.stringify({ ...ref, datasetVersionId: undefined }), "missing_field", "datasetVersionId"],
    ["missing network", JSON.stringify({ ...ref, network: undefined }), "network_required", "network"],
    ["other network", JSON.stringify({ ...ref, network: "previewnet" }), "network_invalid", "network"],
    ["other type", JSON.stringify({ ...ref, type: "model" }), "type_invalid", "type"],
    ["key with a space", JSON.stringify({ ...ref, datasetKey: `${ref.datasetKey} ` }), "key_invalid", "datasetKey"],
    ["uppercase UUID", JSON.stringify({ ...ref, datasetVersionId: "ABCDEF00-32b3-4032-8f3a-dcd70513c598" }), "version_id_invalid", "datasetVersionId"],
    ["too large", text + " ".repeat(8193 - text.length), "file_too_large", null],
  ];
  const { server, log, dir } = install({ answers: says(RESOLVED, OBSERVED) });
  const refused = async (file: string, code: string, field: string | null): Promise<void> => {
    const r = await run([server, file], log);
    assert.deepEqual([r.code, r.report], [64, { result: "invalid_reference", reference: null, resolve: null, observe: null, error: { code, field } }]);
    assert.deepEqual(r.started, []);
  };
  const link = join(dir, "link.json");
  symlinkSync(CITATION, link);
  const fifo = join(dir, "fifo");
  assert.equal(spawnSync("mkfifo", [fifo], { env: { PATH: "/usr/bin:/bin" }, shell: false }).status, 0);
  await Promise.all([
    ...rows.map(([name, content, code, field], i) => t.test(name, async () => {
      const file = join(dir, `${i}.json`);
      writeFileSync(file, content);
      await refused(file, code, field);
    })),
    t.test("no such file", () => refused(join(dir, "SECRET"), "file_unreadable", null)),
    t.test("a folder", () => refused(dir, "file_not_regular", null)),
    t.test("a symbolic link", () => refused(link, "file_not_regular", null)),
    t.test("a named pipe", () => refused(fifo, "file_not_regular", null)),
    ...[[], [server], [server, CITATION, "x"]].map((args) => t.test(`${args.length} arguments`, async () => {
      const r = await run(args, log);
      assert.deepEqual([r.code, r.report.error, r.started], [64, { code: "usage", field: null }, []]);
      assert.match(r.err, /^usage: /);
    })),
  ]);
});

test("a server path that leads to no installation: exit 70, nothing started", async () => {
  const r = await run([join(root, "SECRET/dist/cli.js"), CITATION], join(root, "none"));
  assert.deepEqual([r.code, r.report.error, r.started], [70, { code: "server_not_installed", field: null }, []]);
});

test("the server gets no argument and nothing from the caller's environment", async () => {
  const { server, log } = install({ answers: says(RESOLVED, OBSERVED) });
  const r = await run([server, CITATION], log, { NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_USE_ENV_PROXY: "1", SECRET: "x" });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([r.started[0]?.env, r.started[0]?.args], [[], []]);
});

test("the real executable, its lookups refused: the handshake and one resolve work, and an unreachable Explorer is exit 70", async () => {
  const cli = `
import { Resolver } from "node:dns/promises";
import ${JSON.stringify(url("./fixtures/source-client.ts"))};
for (const kind of ["resolve4", "resolve6"]) Resolver.prototype[kind] = async () => { throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" }); };
await import(${JSON.stringify(url("../src/cli.ts"))});
`;
  const { server, log } = install({ answers: [] }, cli);
  const r = await run([server, CITATION], log);
  assert.deepEqual([r.code, r.report.result, r.report.error], [70, "not_established", null], r.err);
  assert.deepEqual(r.report.resolve.outcome, { kind: "transport", failure: "connection_failed", retryable: true });
});
