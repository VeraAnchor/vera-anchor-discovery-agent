// examples/recheck-delivery.mjs as a recipient runs it: a real process, given an installation, their expectations and a delivery.
// Offline. The verifier is the installed package and the releases are the two synthetic ones it ships. The public answers are
// SYNTHETIC, from the canned server in fixtures/recheck-server.ts: no such publication exists.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  appendFileSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Answer, Script } from "./fixtures/recheck-server.ts";

const url = (path: string): string => new URL(path, import.meta.url).href;
const at = (path: string): string => fileURLToPath(url(path));
const EXAMPLE = at("../examples/recheck-delivery.mjs");
const VERIFIER = dirname(findPackageJSON("@veraanchor/verifier", import.meta.url) as string);
const SHIPPED = join(VERIFIER, "examples/dataset-recipient");
const HANDLE = "SECRET-HANDLE".padEnd(43, "_");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Release = "r1" | "r2";
const json = (path: string): Json => JSON.parse(readFileSync(path, "utf8")) as Json;

const root = mkdtempSync(join(tmpdir(), "recheck-delivery-"));
after(() => { rmSync(root, { recursive: true, force: true }); });

const { verifyDatasetV1Bundle } = await import("@veraanchor/verifier");
const bundles = { r1: json(join(SHIPPED, "deliveries/r1/bundle.json")), r2: json(join(SHIPPED, "deliveries/r2/bundle.json")) };
const computed = { r1: verifyDatasetV1Bundle(bundles.r1).computed, r2: verifyDatasetV1Bundle(bundles.r2).computed };
const KEY = computed.r2.dataset_key;
const refs = {
  r1: { type: "dataset", network: "testnet", datasetKey: KEY, datasetVersionId: "11111111-1111-4111-8111-111111111111" },
  r2: { type: "dataset", network: "testnet", datasetKey: KEY, datasetVersionId: "22222222-2222-4222-8222-222222222222" },
};

// ---- Synthetic public answers, in the shapes of the v2 contract. ----

const MESSAGE = "b".repeat(128);
const MANIFEST = "c".repeat(128);
const facts = (release: Release, over: object = {}): Json => ({
  datasetId: "0d000000-0000-4000-8000-00000000000d", version: release === "r1" ? 1 : 2,
  datasetFingerprint: computed[release].dataset_fingerprint, manifestHash: MANIFEST,
  publication: { network: "testnet", entityKind: "dataset_version", entityId: refs[release].datasetVersionId, topicId: "0.0.7101", sequenceNumber: 4101, messageId: "4101@0.0.7101", transactionId: null },
  ...over,
});
const resolution = (release: Release, claims = facts(release)): Json => ({
  kind: "publication_resolution", resolutionHandle: HANDLE,
  observation: { kind: "publication_observation", source: "explorer", mode: "active_version_snapshot", ref: refs[release], ...claims, check: "not_independently_checked", uncheckedClaims: ["dataset_verification"], limitations: ["explorer_claims_only"] },
});
const seen = { network: "testnet", topicId: "0.0.7101", sequenceNumber: 4101, consensusTimestamp: "1700000000.123456789", messageSha3_512: MESSAGE, messageBytes: 3, transaction: null };
const observation = (release: Release, claims = facts(release), mirror: object = { status: "resolved", reasonCode: null, observation: seen }): Json => ({
  kind: "publication_observation", mode: "publication_observation", ref: refs[release],
  explorer: { source: "explorer", status: "resolved", reasonCode: null, receivedAt: "2026-12-31T00:00:00.000Z", check: "not_independently_checked", observation: claims },
  mirror: { source: "mirror", receivedAt: "2026-12-31T00:00:01.000Z", ...mirror },
  checkedClaims: ["explorer_key_network"], uncheckedClaims: ["dataset_verification"], limitations: ["mirror_locator_only"],
});
const says = (...outcomes: object[]): Answer[] => outcomes.map((outcome) => ({ outcome }));
// Explorer and Mirror both answering for this release, with these claims.
const published = (release: Release, claims = facts(release)): Answer[] => says(resolution(release, claims), observation(release, claims));
const UNAVAILABLE = { status: "unavailable", reasonCode: "MIRROR_HTTP_UNAVAILABLE", observation: null };

// ---- One recipient: an installation, their own two files, and what they received. ----

interface Case { dir: string; log: string; paths: Record<string, string> }
let count = 0;
function receive(answers: readonly Answer[], delivered: Release = "r2", expected: Release = "r2", cited: Release = expected, before = ""): Case {
  const dir = join(root, String(count++));
  const scope = join(dir, "node_modules/@veraanchor");
  const log = join(dir, "log");
  // The verifier is deliberately not in here: the example has to find it where it is told, whatever npm hoisted.
  for (const folder of [join(scope, "evidence-client/dist"), join(scope, "evidence-mcp/dist"), join(dir, "mine"), join(dir, "received")]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(scope, "evidence-client/package.json"), readFileSync(at("../../evidence-client/package.json")));
  writeFileSync(join(scope, "evidence-client/dist/index.js"), `export * from ${JSON.stringify(url("../../evidence-client/src/index.ts"))};\n`);
  writeFileSync(join(scope, "evidence-mcp/package.json"), readFileSync(at("../package.json")));
  const paths = {
    server: join(scope, "evidence-mcp/dist/cli.js"), verifier: VERIFIER,
    "expected-citation": join(dir, "mine/citation.json"), "expected-release": join(dir, "mine/release.json"),
    citation: join(dir, "received/citation.json"), bundle: join(dir, "received/bundle.json"), files: join(dir, "received/files"),
  };
  const script: Script = { log, answers };
  writeFileSync(paths.server, `${before}\nimport { serve } from ${JSON.stringify(url("./fixtures/recheck-server.ts"))};\nserve(${JSON.stringify(script)});\n`);
  writeFileSync(paths["expected-citation"], JSON.stringify(refs[expected]));
  writeFileSync(paths["expected-release"], readFileSync(join(SHIPPED, `trusted/${expected}.reference.json`)));
  writeFileSync(paths.citation, JSON.stringify(refs[cited]));
  writeFileSync(paths.bundle, JSON.stringify(bundles[delivered]));
  cpSync(join(SHIPPED, `deliveries/${delivered}/files`), paths.files, { recursive: true });
  return { dir, log, paths };
}

interface Run { code: number | null; report: Json; err: string; sent: Json[] }
const calls = (log: string): Json[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as Json) : []);
async function run(c: Case, args = Object.entries(c.paths).flatMap(([name, path]) => [`--${name}`, path])): Promise<Run> {
  const child = spawn(process.execPath, [EXAMPLE, ...args], { env: {}, shell: false, stdio: ["ignore", "pipe", "pipe"], timeout: 45000, killSignal: "SIGKILL" });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (t: string) => { out += t; });
  child.stderr.setEncoding("utf8").on("data", (t: string) => { err += t; });
  const code = await new Promise<number | null>((resolve) => { child.on("close", resolve); });
  // For every run: one JSON line, and no handle, absolute path or file content anywhere.
  assert.match(out, /^\{.*\}\n$/, err);
  assert.equal(/SECRET|recheck-delivery-|\/home\/|file:|Refuses|fictional|example-assistant/.test(out + err), false, out + err);
  const report = JSON.parse(out) as Json;
  assert.deepEqual(Object.keys(report), ["result", "reasons", "citation", "policy", "inventory", "publication", "fingerprint", "error"]);
  // For every run: success and exit 0 only together, and only with every part of it.
  const parts = [report.citation.result, report.policy.result, report.inventory.result, report.publication.result, report.fingerprint.result];
  assert.equal(code === 0, JSON.stringify(parts) === '["same","allow","allow","observed","same"]' && report.error === null, out);
  assert.equal(code === 0, report.result === "corresponds");
  return { code, report, err, sent: calls(c.log).filter((e) => "message" in e).map((e) => e.message as Json) };
}
// Nothing was looked up: the server was not even started.
const nothingSent = (c: Case): void => { assert.equal(existsSync(c.log), false, "a server was started"); };
const all = { concurrency: 6 };

test("the expected release, its citation and a matching publication: exit 0, and only the citation is sent", async () => {
  const c = receive(published("r2"));
  const r = await run(c);
  assert.deepEqual([r.code, r.report.result, r.report.reasons, r.report.error], [0, "corresponds", [], null], r.err);
  assert.deepEqual(r.report.citation, { result: "same", expected: refs.r2, received: refs.r2, differs: [] });
  assert.deepEqual(r.report.inventory, { result: "allow", missing: [], unexpected: [], unsupported: [], truncated: false });
  assert.deepEqual([r.report.policy.result, r.report.policy.reason_codes], ["allow", []]);
  const { dataset_fingerprint: fingerprint, bundle_digest: digest } = computed.r2;
  assert.notEqual(fingerprint, digest);
  assert.deepEqual(r.report.fingerprint, { result: "same", contract: "hf-contract-v1", material: "json", domain: "va:dataset:fingerprint:v1", local: fingerprint, explorer: fingerprint });
  assert.deepEqual(r.sent.map((m) => m.method), ["initialize", "notifications/initialized", "tools/call", "tools/call"]);
  assert.deepEqual(r.sent.slice(2).map((m) => m.params), [
    { name: "vera.resolve_public_evidence", arguments: refs.r2 },
    { name: "vera.verify_public_evidence", arguments: { resolutionHandle: HANDLE, mode: "publication_observation" } },
  ]);
  const everything = readFileSync(c.log, "utf8");
  for (const local of [...readdirSync(c.paths.files as string), fingerprint, digest, "received", "mine"]) assert.equal(everything.includes(local), false, local);
});

test("the older release is as acceptable, to a recipient who expects that one", async () => {
  const r = await run(receive(published("r1"), "r1", "r1"));
  assert.deepEqual([r.code, r.report.fingerprint.local], [0, computed.r1.dataset_fingerprint], r.err);
});

test("a release record that names the citation's network agrees with it", async () => {
  const c = receive(published("r2"));
  const release = json(c.paths["expected-release"] as string);
  release.intent.subject.hedera_network = release.policy.subject.hedera_network = "testnet";
  writeFileSync(c.paths["expected-release"] as string, JSON.stringify(release));
  const r = await run(c);
  assert.deepEqual([r.code, r.report.reasons], [0, []], r.err);
});

test("a correct R2 delivery with a valid citation of R1: mismatch, though each is fine alone, and no lookup", async () => {
  const c = receive(published("r1"), "r2", "r2", "r1");
  const r = await run(c);
  assert.deepEqual([r.code, r.report.reasons, r.report.citation.differs], [3, ["citation_differs"], ["datasetVersionId"]]);
  assert.deepEqual([r.report.policy.result, r.report.inventory.result, r.report.publication.result], ["allow", "allow", "not_checked"]);
  nothingSent(c);
});

test("expectations that pair R2 with the citation of R1: the publication is observed, and its fingerprint shows the error", async () => {
  const c = receive(published("r1"));
  for (const name of ["expected-citation", "citation"]) writeFileSync(c.paths[name] as string, JSON.stringify(refs.r1));
  const r = await run(c);
  assert.deepEqual([r.code, r.report.reasons, r.report.publication.result], [3, ["fingerprint_differs"], "observed"]);
  assert.deepEqual([r.report.fingerprint.local, r.report.fingerprint.explorer], [computed.r2.dataset_fingerprint, computed.r1.dataset_fingerprint]);
});

test("a received citation that differs in any field: mismatch by that field, whatever the content, and no lookup", all, async (t) => {
  const rows: [string, object][] = [
    ["datasetVersionId", { datasetVersionId: "33333333-3333-4333-8333-333333333333" }],
    ["network", { network: "mainnet" }],
    ["datasetKey", { datasetKey: "another.example.demo.v1" }],
    ["datasetKey", { datasetKey: KEY.toUpperCase() }],
  ];
  await Promise.all(rows.map(([field, over]) => t.test(`${field}: ${JSON.stringify(over)}`, async () => {
    const c = receive(published("r2"));
    writeFileSync(c.paths.citation as string, JSON.stringify({ ...refs.r2, ...over }));
    const r = await run(c);
    assert.deepEqual([r.code, r.report.reasons, r.report.citation.differs], [3, ["citation_differs"], [field]]);
    nothingSent(c);
  })));
});

test("the expected citation, with another fingerprint: mismatch, whichever other digest stands in its place", all, async (t) => {
  const rows: [string, string][] = [
    ["another release's fingerprint", computed.r1.dataset_fingerprint], ["the bundle digest", computed.r2.bundle_digest],
    ["the Merkle root", computed.r2.merkle_root], ["the manifest hash", MANIFEST], ["the message digest", MESSAGE],
  ];
  await Promise.all(rows.map(([name, datasetFingerprint]) => t.test(name, async () => {
    const r = await run(receive(published("r2", facts("r2", { datasetFingerprint }))));
    assert.deepEqual([r.code, r.report.reasons, r.report.publication.result], [3, ["fingerprint_differs"], "observed"]);
  })));
});

test("a delivery that is not the expected release or folder: mismatch, each part reported, and no lookup", all, async (t) => {
  const file = (c: Case, name: string): string => join(c.paths.files as string, name);
  const rows: [string, (c: Case) => void, string[], (report: Json) => void][] = [
    ["one changed byte", (c) => { appendFileSync(file(c, "report.txt"), " "); }, ["release_differs"], (r) => {
      assert.deepEqual([r.inventory.result, r.policy.differs_from_bundle], ["allow", ["report.txt"]]);
    }],
    ["a missing file", (c) => { rmSync(file(c, "report.txt")); }, ["inventory_differs", "release_differs"], (r) => { assert.deepEqual(r.inventory.missing, ["report.txt"]); }],
    ["no files at all", (c) => { for (const name of readdirSync(c.paths.files as string)) rmSync(file(c, name)); }, ["inventory_differs", "release_differs"], (r) => {
      assert.equal(r.inventory.missing.length, 3);
    }],
    ["an unexpected file", (c) => { writeFileSync(file(c, "old.csv"), "SECRET"); }, ["inventory_differs"], (r) => {
      assert.deepEqual([r.policy.result, r.inventory.unexpected], ["allow", ["old.csv"]]);
    }],
    ["an unexpected folder", (c) => { mkdirSync(file(c, "extra")); }, ["inventory_differs"], (r) => { assert.deepEqual(r.inventory.unexpected, ["extra/"]); }],
    ["a link in place of a file", (c) => {
      cpSync(file(c, "report.txt"), join(c.dir, "elsewhere"));
      rmSync(file(c, "report.txt"));
      symlinkSync(join(c.dir, "elsewhere"), file(c, "report.txt"));
    }, ["inventory_differs", "release_differs"], (r) => { assert.deepEqual(r.inventory.unsupported, ["report.txt"]); }],
    ["a bundle for another Dataset", (c) => {
      writeFileSync(c.paths.bundle as string, JSON.stringify({ ...bundles.r2, dataset_identity: { ...bundles.r2.dataset_identity, dataset_key: "another.example.demo.v1" } }));
    }, ["release_differs"], (r) => { assert.ok(r.policy.findings.some((f: Json) => f.reason_code === "SUBJECT_MISMATCH")); }],
  ];
  await Promise.all([
    ...rows.map(([name, change, reasons, check]) => t.test(name, async () => {
      const c = receive(published("r2"));
      change(c);
      const r = await run(c);
      assert.deepEqual([r.code, r.report.reasons, r.report.citation.result, r.report.fingerprint.local], [3, reasons, "same", null], r.err);
      check(r.report);
      nothingSent(c);
    })),
    t.test("the whole older release, intact", async () => {
      const c = receive(published("r2"), "r1");
      const r = await run(c);
      assert.deepEqual([r.code, r.report.reasons, r.report.inventory.result], [3, ["release_differs"], "allow"]);
      assert.ok(r.report.policy.findings.some((f: Json) => f.reason_code === "EXPECTED_DIGEST_MISMATCH"));
      nothingSent(c);
    }),
  ]);
});

test("local evidence that settles nothing: not_established, and no lookup", all, async (t) => {
  await Promise.all([
    ...["deny", "review"].map((unresolved) => t.test(`a policy that needs a receipt, on_unresolved ${unresolved}`, async () => {
      const c = receive(published("r2"));
      const release = json(c.paths["expected-release"] as string);
      release.policy.required_checks.push("dataset.receipt_binding");
      release.policy.on_unresolved = unresolved;
      writeFileSync(c.paths["expected-release"] as string, JSON.stringify(release));
      const r = await run(c);
      assert.deepEqual([r.code, r.report.policy.result, r.report.reasons], [2, unresolved, ["release_unresolved"]]);
      nothingSent(c);
    })),
    t.test("a folder too deep to list", async () => {
      const c = receive(published("r2"));
      const release = json(c.paths["expected-release"] as string);
      const deep = ["x", "y", "z"].map((top) => `${top}/${"d/".repeat(400)}`);
      for (const folder of deep) mkdirSync(join(c.paths.files as string, folder), { recursive: true });
      release.inventory.push(...deep.map((folder) => `${folder}file`));
      writeFileSync(c.paths["expected-release"] as string, JSON.stringify(release));
      const r = await run(c);
      assert.deepEqual([r.code, r.report.inventory.truncated, r.report.reasons[0]], [2, true, "inventory_unresolved"]);
      // Which files were seen before the limit depends on the file system, so the policy may be unresolved as well.
      assert.ok(r.report.reasons.every((reason: string) => reason.endsWith("_unresolved")));
      nothingSent(c);
    }),
  ]);
});

test("public evidence that is stale, absent or unavailable: not_established, and the local results stand", all, async (t) => {
  const client = (status: string, reasonCode: string): Json => ({ kind: "client", status, reasonCode, missing: [] });
  const source = (status: string, reasonCode: string): Json => ({ kind: "source", source: "explorer", layer: "client_gate", status, reasonCode });
  const mirror = (status: string, reasonCode: string): Answer[] => says(resolution("r2"), observation("r2", facts("r2"), { status, reasonCode, observation: null }));
  // The last column is whether Explorer's fingerprint was still there to compare. Equal is not enough for a success.
  const rows: [string, Answer[], string, string][] = [
    ["stale citation", says(client("stale_reference", "active_version_changed")), "publication_not_confirmed", "not_compared"],
    ["no publication", says(client("incomplete", "version_publication_unavailable")), "publication_not_confirmed", "not_compared"],
    ["not public", says(client("denied", "public_scope_denied")), "publication_not_confirmed", "not_compared"],
    ["unknown Dataset", says(source("not_found", "active_manifest_not_found")), "publication_not_confirmed", "not_compared"],
    ["source conflict", says(source("conflict", "response_network_mismatch")), "publication_not_confirmed", "not_compared"],
    ["Explorer unreachable", says({ kind: "transport", failure: "connection_failed", retryable: true }), "publication_not_established", "not_compared"],
    ["Mirror unavailable", mirror("unavailable", "MIRROR_HTTP_UNAVAILABLE"), "publication_not_established", "same"],
    ["no message", mirror("unavailable", "MIRROR_MESSAGE_NOT_FOUND"), "publication_not_established", "same"],
    ["Mirror conflict", mirror("conflict", "MIRROR_MESSAGE_SCOPE_MISMATCH"), "publication_not_confirmed", "same"],
    ["server ended", [{ fault: "exit" }], "publication_not_established", "not_compared"],
  ];
  await Promise.all(rows.map(([name, answers, reason, compared]) => t.test(name, async () => {
    const r = await run(receive(answers));
    assert.deepEqual([r.code, r.report.result, r.report.reasons, r.report.fingerprint.result], [2, "not_established", [reason], compared]);
    assert.deepEqual([r.report.citation.result, r.report.policy.result, r.report.inventory.result], ["same", "allow", "allow"]);
  })));
});

test("a different fingerprint is a mismatch even when the Mirror is unavailable", async () => {
  const claims = facts("r2", { datasetFingerprint: computed.r1.dataset_fingerprint });
  const r = await run(receive(says(resolution("r2", claims), observation("r2", claims, UNAVAILABLE))));
  assert.deepEqual([r.code, r.report.reasons], [3, ["publication_not_established", "fingerprint_differs"]]);
});

test("a malformed or incomplete answer that looks like a success: not_established, never compared", all, async (t) => {
  const without = (name: string): Json => { const claims = facts("r2"); delete claims[name]; return claims; };
  const same = facts("r2");
  const other = facts("r1").datasetFingerprint as string;
  const dataset = facts("r2", { publication: { ...same.publication, entityKind: "dataset", entityId: same.datasetId } });
  const rows: [string, Answer[], string][] = [
    ["no fingerprint", published("r2", without("datasetFingerprint")), "publication_not_established"],
    ["no fingerprint in the resolution alone", says(resolution("r2", without("datasetFingerprint")), observation("r2")), "fingerprint_not_comparable"],
    ["a fingerprint in a list", says(resolution("r2", facts("r2", { datasetFingerprint: [same.datasetFingerprint] })), observation("r2")), "fingerprint_not_comparable"],
    ["a malformed fingerprint, Mirror unavailable", (() => {
      const claims = facts("r2", { datasetFingerprint: "SHORT" });
      return says(resolution("r2", claims), observation("r2", claims, UNAVAILABLE));
    })(), "publication_not_established"],
    // The matching fingerprint is in one answer only. Neither order may pass, or count as a difference shown.
    ["the match in the observation only", says(resolution("r2", facts("r2", { datasetFingerprint: other })), observation("r2")), "fingerprint_not_comparable"],
    ["the match in the resolution only", says(resolution("r2"), observation("r2", facts("r2", { datasetFingerprint: other }))), "fingerprint_not_comparable"],
    ["another manifest hash", says(resolution("r2"), observation("r2", facts("r2", { manifestHash: null }))), "fingerprint_not_comparable"],
    ["another version number", says(resolution("r2"), observation("r2", facts("r2", { version: 3 }))), "fingerprint_not_comparable"],
    ["a publication of the Dataset, not of the version", published("r2", dataset), "publication_not_established"],
    ["an empty Mirror message", says(resolution("r2"), observation("r2", same, { status: "resolved", reasonCode: null, observation: {} })), "publication_not_established"],
    ["another version resolved", published("r1"), "publication_not_established"],
    ["not JSON", [{ raw: "SECRET\n" }], "publication_not_established"],
  ];
  await Promise.all(rows.map(([name, answers, reason]) => t.test(name, async () => {
    const r = await run(receive(answers));
    assert.deepEqual([r.code, r.report.reasons, r.report.fingerprint.result, r.report.fingerprint.explorer], [2, [reason], "not_compared", null], r.err);
  })));
});

test("expectations that are missing, unusable or not separate: invalid_input by name, and no lookup", all, async (t) => {
  const edit = (name: string, change: (value: Json) => void) => (c: Case): void => {
    const value = json(c.paths[name] as string);
    change(value);
    writeFileSync(c.paths[name] as string, JSON.stringify(value));
  };
  const same = (yours: string, received: string, link: (from: string, to: string) => void) => (c: Case): void => {
    rmSync(c.paths[yours] as string);
    link(c.paths[received] as string, c.paths[yours] as string);
  };
  const [CITED, RELEASE] = ["expected-citation", "expected-release"];
  const rows: [string, (c: Case) => void, string, string | null, string | null][] = [
    ["no expected citation", (c) => { rmSync(c.paths[CITED] as string); }, "path_unreadable", CITED, null],
    ["no expected release", (c) => { rmSync(c.paths[RELEASE] as string); }, "path_unreadable", RELEASE, null],
    ["expected citation without a version", edit(CITED, (v) => { delete v.datasetVersionId; }), "missing_field", CITED, "datasetVersionId"],
    ["expected citation without a network", edit(CITED, (v) => { delete v.network; }), "network_required", CITED, "network"],
    ["a saved report as the expected citation", edit(CITED, (v) => { v.result = "corresponds"; }), "unknown_field", CITED, null],
    ["an empty expected release", (c) => { writeFileSync(c.paths[RELEASE] as string, "{}"); }, "release_record_invalid", RELEASE, null],
    ["an expected release that is null", (c) => { writeFileSync(c.paths[RELEASE] as string, "null"); }, "release_record_invalid", RELEASE, null],
    ["a duplicate member", (c) => { writeFileSync(c.paths[RELEASE] as string, '{"intent":{},"intent":{}}'); }, "json_invalid", RELEASE, null],
    ["a policy the verifier refuses", edit(RELEASE, (v) => { v.policy.schema_version = "SECRET"; }), "release_record_invalid", RELEASE, null],
    ["no expected digest", edit(RELEASE, (v) => { v.intent.expected = []; }), "release_check_refused", null, null],
    ["a policy without the source check", edit(RELEASE, (v) => { v.policy.required_checks.shift(); }), "release_check_refused", null, null],
    ["no inventory", edit(RELEASE, (v) => { delete v.inventory; }), "release_check_refused", null, null],
    ["a release of another Dataset", edit(RELEASE, (v) => { v.intent.subject.id = v.policy.subject.id = "another.example.demo.v1"; }), "expectations_disagree", null, null],
    ["a release on another network", edit(RELEASE, (v) => { v.intent.subject.hedera_network = v.policy.subject.hedera_network = "mainnet"; }), "expectations_disagree", null, null],
    ["a citation on another network than the release", (c) => {
      edit(RELEASE, (v) => { v.intent.subject.hedera_network = "testnet"; })(c);
      edit(CITED, (v) => { v.network = "mainnet"; })(c);
    }, "expectations_disagree", null, null],
    ["the received citation as the expected one", (c) => { c.paths[CITED] = c.paths.citation as string; }, "same_file_as_received", CITED, null],
    ["a hard link to the received citation", same(CITED, "citation", linkSync), "same_file_as_received", CITED, null],
    ["a symbolic link to the received bundle", same(RELEASE, "bundle", symlinkSync), "same_file_as_received", RELEASE, null],
    ["an expected release out of the delivery", (c) => {
      const inside = join(c.paths.files as string, "release.json");
      cpSync(c.paths[RELEASE] as string, inside);
      c.paths[RELEASE] = inside;
    }, "inside_the_delivery", RELEASE, null],
    ["a server out of the delivery", (c) => { c.paths.server = join(c.paths.files as string, "report.txt"); }, "inside_the_delivery", "server", null],
    // What was received can be unusable too.
    ["a received citation that is not one", edit("citation", (v) => { v.datasetVersionId = "R2"; }), "version_id_invalid", "citation", "datasetVersionId"],
    ["a bundle that is not one", (c) => { writeFileSync(c.paths.bundle as string, "[]"); }, "bundle_invalid", "bundle", null],
    ["a file as the folder", (c) => { c.paths.files = c.paths.bundle as string; }, "not_a_folder", "files", null],
  ];
  await Promise.all(rows.map(([name, change, code, input, field]) => t.test(name, async () => {
    const c = receive(published("r2"));
    change(c);
    const r = await run(c);
    const { detail, ...error } = r.report.error;
    assert.deepEqual([r.code, r.report.result, error], [64, "invalid_input", { code, input, field }]);
    assert.equal(detail !== null, code === "release_check_refused", "the verifier's own words, for its own refusals");
    nothingSent(c);
  })));
});

test("arguments: each option exactly once, or usage", all, async (t) => {
  const c = receive(published("r2"));
  const args = Object.entries(c.paths).flatMap(([name, path]) => [`--${name}`, path]);
  const rows: [string, string[]][] = [["none", []], ["one missing", args.slice(2)], ["one twice", [...args, "--server", c.paths.server as string]], ["one unknown", [...args, "--x", "y"]], ["a bare one", [...args, "x"]]];
  await Promise.all(rows.map(([name, given]) => t.test(name, async () => {
    const r = await run(c, given);
    assert.deepEqual([r.code, r.report.error.code], [64, "usage"]);
    assert.match(r.err, /^usage: /);
  })));
  nothingSent(c);
});

test("software that is not where it is said to be: check_failed, and no lookup", all, async (t) => {
  // Outside every installation: from a file inside one, Node would still find its Evidence Client.
  const nowhere = join(root, "nowhere.js");
  writeFileSync(nowhere, "");
  const rows: [string, string, string][] = [["server", "server_not_installed", nowhere], ["verifier", "verifier_not_installed", root]];
  await Promise.all(rows.map(([input, code, path]) => t.test(input, async () => {
    const c = receive(published("r2"));
    c.paths[input] = path;
    const r = await run(c);
    assert.deepEqual([r.code, r.report.result, r.report.error.code, r.report.error.input], [70, "check_failed", code, input]);
    nothingSent(c);
  })));
});

// ---- As a library: what a consumer gets. ----

interface Received { report: Json; files: Map<string, Uint8Array> | null }
const { recheckDelivery } = await import(url("../examples/recheck-delivery.mjs")) as { recheckDelivery: (input: Json) => Promise<Received> };
const input = ({ paths: p }: Case): Json => ({
  server: p.server, verifier: p.verifier, expectedCitation: p["expected-citation"], expectedRelease: p["expected-release"], citation: p.citation, bundle: p.bundle, files: p.files,
});

test("a consumer gets the bytes that were checked, whatever happens to the folder during the lookup", async () => {
  const original = readFileSync(join(SHIPPED, "deliveries/r2/files/report.txt"));
  // The server is the last thing to start, so this rewrites the file after it was checked and before the answer.
  const target = join(root, String(count), "received/files/report.txt");
  const c = receive(published("r2"), "r2", "r2", "r2", `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(target)}, "changed");`);
  const { report, files } = await recheckDelivery(input(c));
  assert.equal(report.result, "corresponds");
  assert.equal(readFileSync(target, "utf8"), "changed");
  assert.deepEqual([...(files as Map<string, Uint8Array>).keys()].sort(), ["findings.csv", "report.txt", "scope.json"]);
  assert.deepEqual(Buffer.from(files?.get("report.txt") as Uint8Array), original);
});

test("a consumer gets no bytes unless everything corresponds, even when the delivery itself was admitted", async () => {
  const c = receive(says(resolution("r2"), observation("r2", facts("r2"), UNAVAILABLE)));
  const { report, files } = await recheckDelivery(input(c));
  assert.deepEqual([report.policy.result, report.inventory.result, report.result, files], ["allow", "allow", "not_established", null]);
  const missing = await recheckDelivery({ ...input(c), expectedCitation: undefined });
  assert.deepEqual([missing.report.error.code, missing.files], ["usage", null]);
});

test("the README's command and code, as written there, in the layout it describes", async () => {
  const readme = readFileSync(at("../README.md"), "utf8");
  const command = /```sh\nnode (recheck-delivery\.mjs [^`]*)```/.exec(readme)?.[1] as string;
  const code = /```js\n(import \{ recheckDelivery \}[^`]*)```/.exec(readme)?.[1] as string;
  const c = receive(published("r2"));
  for (const name of ["recheck-delivery.mjs", "recheck-citation.mjs"]) cpSync(at(`../examples/${name}`), join(c.dir, name));
  symlinkSync(VERIFIER, join(c.dir, "node_modules/@veraanchor/verifier"));
  writeFileSync(join(c.dir, "consumer.mjs"), code);
  const node = async (args: string[]): Promise<[number | null, string]> => {
    const child = spawn(process.execPath, args, { cwd: c.dir, env: {}, shell: false, stdio: ["ignore", "pipe", "ignore"], timeout: 45000, killSignal: "SIGKILL" });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (t: string) => { out += t; });
    return [await new Promise<number | null>((resolve) => { child.on("close", resolve); }), out];
  };
  const [status, out] = await node(command.trim().split(/[\s\\]+/));
  assert.deepEqual([status, (JSON.parse(out) as Json).result], [0, "corresponds"]);
  assert.deepEqual(await node(["consumer.mjs"]), [0, "findings.csv 363\nreport.txt 315\nscope.json 252\n"]);
  appendFileSync(join(c.dir, "received/files/report.txt"), " ");
  assert.deepEqual(await node(["consumer.mjs"]), [1, ""], "the consumer never reaches the files");
});

test("an expected citation that changes during the check: check_failed, and nothing is compared with it", async () => {
  const c = receive(published("r1"));
  // The installed verifier, except that its recipient check rewrites the recipient's file before it returns.
  const verifier = join(c.dir, "verifier");
  mkdirSync(join(verifier, "examples"), { recursive: true });
  writeFileSync(join(verifier, "package.json"), JSON.stringify({ name: "@veraanchor/verifier", type: "module", exports: { ".": { import: "./index.js" } } }));
  writeFileSync(join(verifier, "index.js"), `export * from ${JSON.stringify(import.meta.resolve("@veraanchor/verifier"))};\n`);
  writeFileSync(join(verifier, "examples/dataset-recipient.mjs"), `
import { writeFileSync } from "node:fs";
import * as real from ${JSON.stringify(pathToFileURL(join(VERIFIER, "examples/dataset-recipient.mjs")).href)};
export const receiveDataset = async (...args) => {
  const received = await real.receiveDataset(...args);
  writeFileSync(${JSON.stringify(c.paths["expected-citation"])}, ${JSON.stringify(JSON.stringify(refs.r1))});
  return received;
};
`);
  const { report, files } = await recheckDelivery({ ...input(c), verifier });
  assert.deepEqual([report.result, report.error.code, report.publication.result, report.fingerprint.explorer, files], ["check_failed", "expectation_changed", "not_checked", null, null]);
});
