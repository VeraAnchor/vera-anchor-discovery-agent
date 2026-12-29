// Constants, limits and raw schemas. Offline; fixtures inline. The client source entry is read only to pin vocabulary.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as C from "../../evidence-client/src/index.ts";
import * as S from "../src/schemas.ts";

const V = "1a111111-2222-4333-8444-55555555555f";
const ref = (over: Record<string, unknown> = {}) => ({ type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V, ...over });
const search = (over: Record<string, unknown> = {}) => ({ type: "dataset", network: "testnet", q: "demo", ...over });

function deeplyFrozen(v: unknown): boolean {
  if (v === null || typeof v !== "object") return true;
  return Object.isFrozen(v) && Object.values(v).every(deeplyFrozen);
}

// Every schema node reachable from a schema, with its path.
function nodes(schema: unknown, path = "$"): [string, Record<string, unknown>][] {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return [];
  const s = schema as Record<string, unknown>;
  const out: [string, Record<string, unknown>][] = [[path, s]];
  if (s.properties) for (const [k, v] of Object.entries(s.properties)) out.push(...nodes(v, `${path}.${k}`));
  if (s.items) out.push(...nodes(s.items, `${path}[]`));
  if (Array.isArray(s.oneOf)) s.oneOf.forEach((b, i) => out.push(...nodes(b, `${path}|${i}`)));
  return out;
}

const ALL_SCHEMAS = [S.EMPTY_INPUT_SCHEMA, S.SEARCH_INPUT_SCHEMA, S.REF_INPUT_SCHEMA, ...Object.values(S.OUTPUT_SCHEMAS)];

test("identity constants", () => {
  assert.equal(S.PACKAGE_NAME, "@veraanchor/evidence-mcp");
  assert.equal(S.SERVER_NAME, "vera-evidence-mcp");
  assert.equal(S.RESULT_SCHEMA_VERSION, "va.evidence-mcp.result.v1");
  assert.equal(S.CAPABILITIES_VERSION, "va.evidence-mcp.capabilities.v4");
  assert.deepEqual(S.NETWORKS, ["testnet", "mainnet"]);
});

test("five tools in the frozen order, with states that follow the two read operations only", () => {
  assert.deepEqual(S.TOOL_NAMES, [
    "vera.get_capabilities", "vera.search_public_evidence", "vera.resolve_public_evidence", "vera.verify_public_evidence",
    "vera.build_verification_report",
  ]);
  assert.equal(
    JSON.stringify(S.toolStates(false, false)),
    '[{"name":"vera.get_capabilities","state":"available"},{"name":"vera.search_public_evidence","state":"not_qualified"},'
    + '{"name":"vera.resolve_public_evidence","state":"not_qualified"},{"name":"vera.verify_public_evidence","state":"unsupported"},'
    + '{"name":"vera.build_verification_report","state":"unsupported"}]',
  );
  for (const [search, resolve] of [[true, false], [false, true], [true, true]] as const) {
    const states = S.toolStates(search, resolve);
    assert.deepEqual(states.map((t) => t.name), S.TOOL_NAMES);
    assert.deepEqual(states.map((t) => t.state), ["available", search ? "available" : "not_qualified", resolve ? "available" : "not_qualified", "unsupported", "unsupported"]);
  }
});

test("limits object is the addendum's closed object, byte for byte", () => {
  assert.equal(
    JSON.stringify(S.LIMITS),
    '{"inboundBytes":16384,"rawQueryMaxUnits":512,"jsonDepth":64,"outboundBytes":524288,"searchLimitMin":1,"searchLimitMax":20,'
    + '"searchLimitDefault":10,"maxGetsPerCall":1,"upstreamBytes":524288,"readTimeoutMs":3000,"deadlineMs":10000,'
    + '"maxConcurrentCalls":8,"bucketCapacity":30,"refillPerSecond":0.5,"defaultCooldownMs":60000,"stderrLineBytes":160,'
    + '"stderrLines":64,"errorMessageBytes":64,"shutdownGraceMs":2000}',
  );
});

test("limits agree with the committed client", () => {
  assert.equal(S.LIMITS.searchLimitMin, C.SEARCH_LIMIT.min);
  assert.equal(S.LIMITS.searchLimitMax, C.SEARCH_LIMIT.max);
  assert.equal(S.LIMITS.searchLimitDefault, C.SEARCH_LIMIT.default);
  assert.equal(S.LIMITS.jsonDepth, C.JSON_MAX_DEPTH);
  assert.equal(S.LIMITS.upstreamBytes, C.EXPLORER_MAX_RESPONSE_BYTES);
  assert.equal(S.LIMITS.readTimeoutMs, C.EXPLORER_TIMEOUT_MS);
  assert.equal(S.LIMITS.deadlineMs, C.EXPLORER_DEADLINE_MS.default);
});

test("input schemas are the contract's raw values, byte for byte", () => {
  assert.equal(JSON.stringify(S.EMPTY_INPUT_SCHEMA), '{"type":"object","additionalProperties":false,"properties":{}}');
  assert.equal(
    JSON.stringify(S.SEARCH_INPUT_SCHEMA),
    '{"type":"object","additionalProperties":false,"required":["type","network","q"],"properties":{"type":{"const":"dataset"},'
    + '"network":{"enum":["testnet","mainnet"]},"q":{"type":"string","minLength":1,"maxLength":512},'
    + '"limit":{"type":"integer","minimum":1,"maximum":20,"default":10}}}',
  );
  assert.equal(
    JSON.stringify(S.REF_INPUT_SCHEMA),
    '{"type":"object","additionalProperties":false,"required":["type","network","datasetKey","datasetVersionId"],"properties":{'
    + '"type":{"const":"dataset"},"network":{"enum":["testnet","mainnet"]},'
    + '"datasetKey":{"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$"},'
    + '"datasetVersionId":{"type":"string","pattern":"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"}}}',
  );
  const props = S.REF_INPUT_SCHEMA.properties as Record<string, { pattern?: string }>;
  assert.equal(props.datasetKey?.pattern, C.DATASET_KEY_PATTERN.source);
  assert.equal(props.datasetVersionId?.pattern, C.UUID_PATTERN.source);
});

test("every exported value is deeply frozen and rejects mutation", () => {
  for (const v of [S.LIMITS, S.TOOL_NAMES, S.toolStates(true, false), S.NETWORKS, S.OUTPUT_SCHEMAS, S.TRANSPORT_FAILURES, S.SERVER_STATUSES,
    S.REMEDIES, S.SEARCH_LIMITATIONS, S.RESOLUTION_LIMITATIONS, S.UNCHECKED_CLAIMS, S.VERIFY_MISSING, S.REPORT_MISSING,
    S.SCHEMA_KEYWORDS, ...ALL_SCHEMAS]) {
    assert.equal(deeplyFrozen(v), true);
  }
  assert.throws(() => { (S.LIMITS as { deadlineMs: number }).deadlineMs = 1; }, TypeError);
  assert.throws(() => { (S.SEARCH_INPUT_SCHEMA.required as string[]).push("x"); }, TypeError);
  assert.throws(() => { (S.SEARCH_INPUT_SCHEMA.properties as Record<string, unknown>).extra = {}; }, TypeError);
  assert.throws(() => { (S.TOOL_NAMES as unknown as string[]).reverse(); }, TypeError);
});

test("every object level is closed and uses only the supported keyword subset", () => {
  let objects = 0;
  for (const schema of ALL_SCHEMAS) {
    for (const [path, node] of nodes(schema)) {
      for (const k of Object.keys(node)) assert.ok((S.SCHEMA_KEYWORDS as readonly string[]).includes(k), `${path}: ${k}`);
      if (node.type === "object" || node.properties !== undefined) {
        objects++;
        assert.equal(node.type, "object", path);
        assert.equal(node.additionalProperties, false, path);
      }
    }
  }
  assert.ok(objects > 60);
});

test("every output object requires all of its properties and every outcome branch requires kind", () => {
  for (const schema of Object.values(S.OUTPUT_SCHEMAS)) {
    for (const [path, node] of nodes(schema)) {
      if (node.type === "object") assert.deepEqual(node.required, Object.keys(node.properties as object), path);
    }
    const outcome = (schema.properties as Record<string, { oneOf: Record<string, unknown>[] }>).outcome;
    assert.ok(outcome !== undefined);
    for (const b of outcome.oneOf) assert.ok((b.required as string[]).includes("kind"));
  }
});

test("each tool's output schema names its own tool and outcome kinds only", () => {
  const kinds = (tool: S.ToolName) => {
    const outcome = (S.OUTPUT_SCHEMAS[tool].properties as Record<string, { oneOf: { properties: { kind: { const: string } } }[] }>).outcome;
    return [...new Set(outcome?.oneOf.map((b) => b.properties.kind.const))];
  };
  assert.deepEqual(kinds("vera.get_capabilities"), ["capabilities", "invalid_input", "server"]);
  assert.deepEqual(kinds("vera.search_public_evidence"), ["search_results", "client", "source", "transport", "invalid_input", "server"]);
  assert.deepEqual(kinds("vera.resolve_public_evidence"), ["publication_resolution", "client", "source", "transport", "invalid_input", "server"]);
  assert.deepEqual(kinds("vera.verify_public_evidence"), ["client", "invalid_input", "server"]);
  assert.deepEqual(kinds("vera.build_verification_report"), ["client", "invalid_input", "server"]);
  for (const t of S.TOOL_NAMES) assert.deepEqual((S.OUTPUT_SCHEMAS[t].properties as Record<string, unknown>).tool, { const: t });
});

test("no schema carries an assurance field or a receipt time", () => {
  const text = JSON.stringify(ALL_SCHEMAS);
  for (const word of ["verified", "valid\"", "trusted", "score", "pass\"", "receipt", "receivedAt", "timestamp"]) {
    assert.equal(text.includes(`"${word}`), false, word);
  }
});

test("vocabulary is the committed client's, in the client's order", () => {
  assert.equal(S.NOT_INDEPENDENTLY_CHECKED, C.NOT_INDEPENDENTLY_CHECKED);
  assert.deepEqual(S.SEARCH_LIMITATIONS, C.SEARCH_LIMITATIONS);
  assert.deepEqual(S.RESOLUTION_LIMITATIONS, C.RESOLUTION_LIMITATIONS);
  assert.deepEqual(S.UNCHECKED_CLAIMS, C.UNCHECKED_CLAIMS);
  assert.equal(JSON.stringify(S.TRANSPORT_FAILURES), JSON.stringify(C.TRANSPORT_FAILURES));
  assert.deepEqual(S.NETWORKS, C.NETWORKS);
  assert.deepEqual(S.VERIFY_MISSING, C.clientOutcome("unsupported", "operation_unsupported", ["qualified_verifier_release", "qualified_network"]).missing);
  assert.deepEqual(S.REPORT_MISSING, C.reportUnavailable().missing);
});

test("every status and reason pairing in the output schemas exists in the client's closed tables", () => {
  let client = 0, source = 0, codes = 0;
  for (const schema of Object.values(S.OUTPUT_SCHEMAS)) {
    const branches = (schema.properties as Record<string, { oneOf: { properties: Record<string, { const?: unknown; enum?: string[]; properties?: Record<string, { enum: string[] }> }> }[] }>).outcome?.oneOf ?? [];
    for (const b of branches) {
      const p = b.properties;
      if (p.kind?.const === "client") {
        const table = C.CLIENT_OUTCOME_REASONS[p.status?.const as keyof typeof C.CLIENT_OUTCOME_REASONS] as readonly string[];
        for (const r of p.reasonCode?.enum ?? []) { assert.ok(table.includes(r), r); client++; }
      }
      if (p.kind?.const === "source") {
        const table = C.EXPLORER_GATE_REASONS[p.status?.const as keyof typeof C.EXPLORER_GATE_REASONS] as readonly string[];
        for (const r of p.reasonCode?.enum ?? []) { assert.ok(table.includes(r), r); source++; }
      }
      if (p.kind?.const === "invalid_input") {
        for (const c of p.error?.properties?.code?.enum ?? []) { assert.ok((C.VALIDATION_CODES as readonly string[]).includes(c), c); codes++; }
      }
    }
  }
  assert.ok(client > 10 && source > 10 && codes > 30);
});

test("the client's default capabilities value fits the nested client schema", () => {
  const caps = (S.OUTPUT_SCHEMAS["vera.get_capabilities"].properties as Record<string, { oneOf: { properties: Record<string, S.JsonSchema> }[] }>).outcome?.oneOf[0]?.properties.client;
  assert.ok(caps !== undefined);
  assert.equal(S.conforms(caps, C.DEFAULT_CAPABILITIES), true);
  for (const testnet of [true, { search: true }, { resolve: true }, { search: true, resolve: true }, {}]) {
    const enabled = C.createCapabilities({ networks: { testnet } });
    assert.ok(enabled.ok);
    assert.equal(S.conforms(caps, enabled.value), true, JSON.stringify(testnet));
  }
  assert.equal(S.conforms(caps, { ...C.DEFAULT_CAPABILITIES, verifier: { name: "x" } }), false);
  assert.equal(S.conforms(caps, { ...C.DEFAULT_CAPABILITIES, networks: { testnet: { ...C.DEFAULT_CAPABILITIES.networks.testnet, enabled: true }, mainnet: C.DEFAULT_CAPABILITIES.networks.mainnet } }), false);
});

test("review FIX 2: the nested client identity is the pinned client literal, never free text", () => {
  const caps = (S.OUTPUT_SCHEMAS["vera.get_capabilities"].properties as Record<string, { oneOf: { properties: Record<string, S.JsonSchema> }[] }>).outcome?.oneOf[0]?.properties.client;
  assert.ok(caps !== undefined);
  assert.equal(S.CLIENT_VERSION, C.CLIENT_VERSION);
  assert.equal(C.DEFAULT_CAPABILITIES.client.version, S.CLIENT_VERSION);
  const withClient = (client: unknown): unknown => ({ ...C.DEFAULT_CAPABILITIES, client });
  assert.equal(S.conforms(caps, withClient({ name: C.CLIENT_NAME, version: C.CLIENT_VERSION })), true);
  for (const version of ["/synthetic/probe", "0.1.0\n", "0.1.0\nError: at /home/x", "0.0.0", "0.0.1", "1.0.0", " 0.1.0", "0.1.0 ", "", "LEAK_MARKER", 0, null, ["0.1.0"]]) {
    assert.equal(S.conforms(caps, withClient({ name: C.CLIENT_NAME, version })), false, JSON.stringify(version));
  }
  assert.equal(S.conforms(caps, withClient({ name: "/synthetic/probe", version: C.CLIENT_VERSION })), false);
  assert.equal(S.conforms(caps, withClient({ name: C.CLIENT_NAME, version: C.CLIENT_VERSION, build: "/synthetic/probe" })), false);
});

test("EMPTY: only the empty object", () => {
  assert.equal(S.conforms(S.EMPTY_INPUT_SCHEMA, {}), true);
  assert.equal(S.conforms(S.EMPTY_INPUT_SCHEMA, Object.create(null)), true);
  for (const bad of [{ a: 1 }, { network: "testnet" }, [], null, "x", 1, undefined]) assert.equal(S.conforms(S.EMPTY_INPUT_SCHEMA, bad), false);
});

test("SEARCH: missing required, wrong type, enum, range and extra properties are rejected beside a valid neighbor", () => {
  const ok = (v: unknown) => assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, v), true);
  const no = (v: unknown) => assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, v), false);
  ok(search());
  ok(search({ limit: 1 }));
  ok(search({ limit: 20 }));
  ok(search({ network: "mainnet" }));
  for (const k of ["type", "network", "q"]) { const v: Record<string, unknown> = search(); delete v[k]; no(v); }
  no(search({ type: "proof" }));
  no(search({ type: "Dataset" }));
  no(search({ network: "previewnet" }));
  no(search({ network: "TESTNET" }));
  no(search({ network: null }));
  no(search({ q: "" }));
  no(search({ q: 1 }));
  ok(search({ q: "a".repeat(512) }));
  no(search({ q: "a".repeat(513) }));
  no(search({ limit: 0 }));
  no(search({ limit: 21 }));
  no(search({ limit: 1.5 }));
  no(search({ limit: "10" }));
  no(search({ limit: null }));
  no(search({ cursor: "x" }));
  no(search({ url: "https://example.invalid" }));
});

test("REF: missing required, wrong type, enum, pattern and extra properties are rejected beside a valid neighbor", () => {
  const ok = (v: unknown) => assert.equal(S.conforms(S.REF_INPUT_SCHEMA, v), true);
  const no = (v: unknown) => assert.equal(S.conforms(S.REF_INPUT_SCHEMA, v), false);
  ok(ref());
  ok(ref({ network: "mainnet", datasetKey: "A.b_c:d-9" }));
  ok(ref({ datasetKey: "a".repeat(256) }));
  for (const k of ["type", "network", "datasetKey", "datasetVersionId"]) { const v: Record<string, unknown> = ref(); delete v[k]; no(v); }
  no(ref({ type: "proof" }));
  no(ref({ network: "local" }));
  no(ref({ datasetKey: "" }));
  no(ref({ datasetKey: "-leading" }));
  no(ref({ datasetKey: "has space" }));
  no(ref({ datasetKey: "a/b" }));
  no(ref({ datasetKey: "a".repeat(257) }));
  no(ref({ datasetKey: 7 }));
  no(ref({ datasetVersionId: V.toUpperCase() }));
  no(ref({ datasetVersionId: "latest" }));
  no(ref({ datasetVersionId: V.slice(1) }));
  no(ref({ datasetVersionId: `${V}\n` }));
  no(ref({ version: 2 }));
  no(ref({ handle: "h1" }));
});

test("what the schemas alone accept is recorded: the parsers, not the schemas, decide", () => {
  // R:66. Each of these fails the combined gate (tools.test.ts) although the advertised schema accepts it.
  assert.equal(S.conforms(S.REF_INPUT_SCHEMA, ref({ datasetKey: "metrics" })), true);
  assert.equal(S.conforms(S.REF_INPUT_SCHEMA, ref({ datasetKey: "a..b" })), true);
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, search({ q: "   " })), true);
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, search({ q: "a".repeat(129) })), true);
  assert.equal(C.parseDatasetRef(ref({ datasetKey: "metrics" })).ok, false);
  assert.equal(C.parseDatasetRef(ref({ datasetKey: "a..b" })).ok, false);
  assert.equal(C.parseSearchInput(search({ q: "   " })).ok, false);
  assert.equal(C.parseSearchInput(search({ q: "a".repeat(129) })).ok, false);
});

test("schema string lengths count code points, not UTF-16 units", () => {
  const astral = "\u{1F600}";
  assert.equal(astral.repeat(512).length, 1024);
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, search({ q: astral.repeat(512) })), true);
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, search({ q: astral.repeat(513) })), false);
});

test("conforms never coerces, inserts defaults, strips keys or invokes getters", () => {
  const input = search();
  const before = JSON.stringify(input);
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, input), true);
  assert.equal(JSON.stringify(input), before);
  assert.equal("limit" in input, false);

  let read = 0;
  const trap = search();
  Object.defineProperty(trap, "q", { enumerable: true, get() { read++; return "demo"; } });
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, trap), false);
  assert.equal(read, 0);

  const hidden = search();
  Object.defineProperty(hidden, "extra", { enumerable: false, value: 1 });
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, hidden), false);
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, { ...search(), [Symbol("s")]: 1 }), false);
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, JSON.parse('{"type":"dataset","network":"testnet","q":"demo","__proto__":{"a":1}}')), false);
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, new (class Search { type = "dataset"; network = "testnet"; q = "demo"; })()), false);
  const proxy = new Proxy(search(), { ownKeys() { throw new Error("/home/secret/path"); } });
  assert.equal(S.conforms(S.SEARCH_INPUT_SCHEMA, proxy), false);
});

test("a schema outside the supported subset never passes anything", () => {
  assert.equal(S.conforms({ type: "string", format: "uri" }, "https://example.invalid"), false);
  assert.equal(S.conforms({ $ref: "https://example.invalid/schema.json" }, {}), false);
  assert.equal(S.conforms({ type: "object", properties: { a: { type: "string" } } }, { a: "x" }), false);
  assert.equal(S.conforms({ type: "object", additionalProperties: false, properties: { a: { type: "string" } } }, { a: "x" }), true);
  assert.equal(S.conforms({ oneOf: [{ type: "string" }, { type: "string", minLength: 1 }] }, "x"), false);
  assert.equal(S.conforms({ oneOf: [{ type: "string" }, { type: "null" }] }, "x"), true);
});

test("utf8Bytes equals the encoder's byte count", () => {
  const enc = new TextEncoder();
  for (const s of ["", "abc", "é", "€", "\u{1F600}", "a\u{1F600}b€é", "\ud800", "\udc00x", "x\ud800", "\r\n\t\u0000"]) {
    assert.equal(S.utf8Bytes(s), enc.encode(s).length, JSON.stringify(s));
  }
});
