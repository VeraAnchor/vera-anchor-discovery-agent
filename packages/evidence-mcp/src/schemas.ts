// @veraanchor/evidence-mcp core: constants, limits and raw JSON Schema 2020-12 values.
// Sources: stdio-mcp-contract-closure.md (S) and the binding addendum in stdio-mcp-contract-review.md (R).
// Pure data and pure functions. No imports, no I/O, no clock, no randomness. Every exported value is deeply frozen.
// The schemas are raw objects for a later adapter to wrap; they are never handed to an SDK from here.

export const PACKAGE_NAME = "@veraanchor/evidence-mcp";
export const SERVER_NAME = "vera-evidence-mcp";
export const RESULT_SCHEMA_VERSION = "va.evidence-mcp.result.v1";
export const CAPABILITIES_VERSION = "va.evidence-mcp.capabilities.v4";
// The pinned Evidence Client version the v4 capabilities are bound to (client contracts.ts CLIENT_VERSION). The
// nested client identity is this literal and nothing else: injected metadata is never free text in an output.
export const CLIENT_VERSION = "0.0.0";

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

export const NETWORKS = Object.freeze(["testnet", "mainnet"] as const);
export type Network = (typeof NETWORKS)[number];

// Frozen tools/list order (S:37-48, R:53-59).
export const TOOL_NAMES = Object.freeze([
  "vera.get_capabilities",
  "vera.search_public_evidence",
  "vera.resolve_public_evidence",
  "vera.verify_public_evidence",
  "vera.build_verification_report",
] as const);
export type ToolName = (typeof TOOL_NAMES)[number];

export interface ToolState {
  readonly name: ToolName;
  readonly state: "available" | "not_qualified" | "unsupported";
}

// Capability metadata only. A read tool is `available` once its operation is qualified on at least one network; which
// one is under `client.networks`. `not_qualified` is never a call outcome (R:60).
// `observe` is true only under the handle contract below, where publication observation is enabled on a network.
export const toolStates = (search: boolean, resolve: boolean, observe = false): readonly ToolState[] => deepFreeze([
  { name: "vera.get_capabilities", state: "available" },
  { name: "vera.search_public_evidence", state: search ? "available" : "not_qualified" },
  { name: "vera.resolve_public_evidence", state: resolve ? "available" : "not_qualified" },
  { name: "vera.verify_public_evidence", state: observe ? "available" : "unsupported" },
  { name: "vera.build_verification_report", state: "unsupported" },
]);

// Closed `limits` object, in wire order (R:62-65).
export const LIMITS = deepFreeze({
  inboundBytes: 16384,
  rawQueryMaxUnits: 512,
  jsonDepth: 64,
  outboundBytes: 524288,
  searchLimitMin: 1,
  searchLimitMax: 20,
  searchLimitDefault: 10,
  maxGetsPerCall: 1,
  upstreamBytes: 524288,
  readTimeoutMs: 3000,
  deadlineMs: 10000,
  maxConcurrentCalls: 8,
  bucketCapacity: 30,
  refillPerSecond: 0.5,
  defaultCooldownMs: 60000,
  stderrLineBytes: 160,
  stderrLines: 64,
  errorMessageBytes: 64,
  shutdownGraceMs: 2000,
} as const);

// UTF-8 byte length of a string without allocating. A lone surrogate counts as U+FFFD (3 bytes), as an encoder writes it.
export function utf8Bytes(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) { n += 4; i++; } else n += 3;
    } else n += 3;
  }
  return n;
}

// ---- Raw schema helpers ----

export type JsonSchema = { readonly [keyword: string]: unknown };

// Closed object with every listed property required: no optional omissions anywhere in an output.
const obj = (properties: Record<string, JsonSchema>): JsonSchema => ({
  type: "object", additionalProperties: false, required: Object.keys(properties), properties,
});
const lit = (value: unknown): JsonSchema => ({ const: value });
const oneOfValues = (values: readonly unknown[]): JsonSchema => ({ enum: [...values] });

const KEY_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$";
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const HEX512_PATTERN = "^[0-9a-f]{128}$";

// ---- Input schemas (S:57-67). Advertised only; the injected parsers decide (R:66-69). ----

export const EMPTY_INPUT_SCHEMA: JsonSchema = deepFreeze({ type: "object", additionalProperties: false, properties: {} });

export const SEARCH_INPUT_SCHEMA: JsonSchema = deepFreeze({
  type: "object",
  additionalProperties: false,
  required: ["type", "network", "q"],
  properties: {
    type: { const: "dataset" },
    network: { enum: ["testnet", "mainnet"] },
    q: { type: "string", minLength: 1, maxLength: 512 },
    limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
  },
});

export const REF_INPUT_SCHEMA: JsonSchema = deepFreeze({
  type: "object",
  additionalProperties: false,
  required: ["type", "network", "datasetKey", "datasetVersionId"],
  properties: {
    type: { const: "dataset" },
    network: { enum: ["testnet", "mainnet"] },
    datasetKey: { type: "string", pattern: KEY_PATTERN },
    datasetVersionId: { type: "string", pattern: UUID_PATTERN },
  },
});

// ---- Output vocabulary. Literal copies of the client's closed tables; a test pins them to the client source. ----

export const NOT_INDEPENDENTLY_CHECKED = "not_independently_checked";
export const SEARCH_LIMITATIONS = Object.freeze([
  "explorer_claims_only", "single_page", "not_verification", "origin_unauthenticated", "freshness_unknown",
] as const);
export const RESOLUTION_LIMITATIONS = Object.freeze([
  "explorer_claims_only", "active_version_snapshot", "not_historical_resolution", "origin_unauthenticated",
  "freshness_unknown", "no_mirror_observation", "no_policy_authority",
] as const);
export const UNCHECKED_CLAIMS = Object.freeze([
  "dataset_contents", "plaintext", "ownership", "scientific_validity", "message_dataset_binding",
  "transaction_message_binding", "consensus_authenticity", "policy_approval", "dataset_verification",
] as const);

// failure -> retryable. http_unavailable is the one variable entry: the client decides it per status (R:71).
export const TRANSPORT_FAILURES = deepFreeze({
  timeout: true, rate_limited: true, http_unavailable: true, connection_failed: true, transport_failed: false,
  list_unavailable: false, upstream_denied: false, upstream_rejected: false, unexpected_status: false, redirect_denied: false,
  final_url_mismatch: false, response_too_large: false, egress_denied: false, response_malformed: false,
  media_type_invalid: false, encoding_invalid: false, json_invalid: false, deadline_exceeded: true,
} as const);
export type TransportFailure = keyof typeof TRANSPORT_FAILURES;

export const SERVER_STATUSES = deepFreeze({ busy: true, rate_limited: true, response_too_large: false, internal_error: false } as const);
export type ServerStatus = keyof typeof SERVER_STATUSES;

export const REMEDIES = Object.freeze(["fix_arguments", "retry_later", "select_again", "await_qualification", "none"] as const);
// The handle contract adds one: resolve the reference again for a new handle.
export const HANDLE_REMEDY = "resolve_again";
export type Remedy = (typeof REMEDIES)[number] | typeof HANDLE_REMEDY;

export const VERIFY_MISSING = Object.freeze(["qualified_verifier_release", "qualified_network"] as const);
export const REPORT_MISSING = Object.freeze(["native_observation_report_profile"] as const);

// ---- Output schema parts ----

const NETWORK = oneOfValues(NETWORKS);
const REF = obj({
  type: lit("dataset"),
  network: NETWORK,
  datasetKey: { type: "string", pattern: KEY_PATTERN },
  datasetVersionId: { type: "string", pattern: UUID_PATTERN },
});
const EXPLORER_URL = {
  type: "string", maxLength: 1024, pattern: "^https://veraanchor\\.com/datasets/[A-Za-z0-9_.%-]+\\?network=(?:testnet|mainnet)$",
};

const SEARCH_RESULTS = obj({
  kind: lit("search_results"),
  network: NETWORK,
  candidates: {
    type: "array",
    maxItems: 20,
    items: obj({
      ref: REF,
      title: { type: ["string", "null"], minLength: 1, maxLength: 256 },
      explorerUrl: EXPLORER_URL,
      check: lit(NOT_INDEPENDENTLY_CHECKED),
    }),
  },
  hasMore: { type: "boolean" },
  excluded: { type: "boolean" },
  check: lit(NOT_INDEPENDENTLY_CHECKED),
  limitations: lit([...SEARCH_LIMITATIONS]),
});

const TOPIC_ID = { type: "string", maxLength: 64, pattern: "^0\\.0\\.[1-9][0-9]*$" };
const SEQUENCE_NUMBER = { type: "integer", minimum: 1, maximum: 9007199254740991 };
const DATASET_ID = { type: "string", pattern: UUID_PATTERN };
const DATASET_VERSION = { type: "integer", minimum: 1, maximum: 2147483647 };
const FINGERPRINT = { type: "string", pattern: HEX512_PATTERN };
const MANIFEST_HASH = { type: ["string", "null"], pattern: HEX512_PATTERN };
// A message locator bound to one Dataset version.
const VERSION_PUBLICATION = obj({
  network: NETWORK,
  entityKind: lit("dataset_version"),
  entityId: { type: "string", pattern: UUID_PATTERN },
  topicId: TOPIC_ID,
  sequenceNumber: SEQUENCE_NUMBER,
  messageId: { type: "string", maxLength: 96, pattern: "^[1-9][0-9]*@0\\.0\\.[1-9][0-9]*$" },
  transactionId: { type: ["string", "null"], maxLength: 256, pattern: "^0\\.0\\.[0-9]+[@-][0-9]{1,12}[.-][0-9]{1,9}$" },
});
const RESOLUTION_OBSERVATION = obj({
  kind: lit("publication_observation"),
  source: lit("explorer"),
  mode: lit("active_version_snapshot"),
  ref: REF,
  datasetId: DATASET_ID,
  version: DATASET_VERSION,
  datasetFingerprint: FINGERPRINT,
  manifestHash: MANIFEST_HASH,
  publication: VERSION_PUBLICATION,
  check: lit(NOT_INDEPENDENTLY_CHECKED),
  uncheckedClaims: lit([...UNCHECKED_CLAIMS]),
  limitations: lit([...RESOLUTION_LIMITATIONS]),
});
const PUBLICATION_RESOLUTION = obj({ kind: lit("publication_resolution"), observation: RESOLUTION_OBSERVATION });

const clientBranch = (status: string, reasons: readonly string[], missing: readonly string[]): JsonSchema => obj({
  kind: lit("client"), status: lit(status), reasonCode: oneOfValues(reasons), missing: lit([...missing]),
});
const DENIED = clientBranch("denied", ["network_disabled", "operation_disabled", "public_scope_denied"], []);
const INCOMPLETE = clientBranch(
  "incomplete", ["publication_unavailable", "message_locator_unavailable", "version_publication_unavailable"], [],
);
const STALE = clientBranch("stale_reference", ["active_version_changed"], []);
const VERIFY_UNSUPPORTED = clientBranch("unsupported", ["operation_unsupported"], VERIFY_MISSING);
const REPORT_UNSUPPORTED = clientBranch("unsupported", ["report_unavailable"], REPORT_MISSING);

const sourceBranch = (status: string, reasons: readonly string[]): JsonSchema => obj({
  kind: lit("source"), source: lit("explorer"), layer: lit("client_gate"), status: lit(status), reasonCode: oneOfValues(reasons),
});
const SEARCH_SOURCE = [
  sourceBranch("unavailable", ["network_unconfirmed", "response_invalid"]),
  sourceBranch("conflict", ["network_header_mismatch", "response_network_mismatch", "page_inconsistent"]),
];
const RESOLVE_SOURCE = [
  sourceBranch("not_found", ["active_manifest_not_found"]),
  sourceBranch("unavailable", ["network_unconfirmed", "response_invalid", "identity_unavailable", "enabled_state_unavailable"]),
  sourceBranch("conflict", ["network_header_mismatch", "response_network_mismatch", "dataset_key_mismatch"]),
];

// Three disjoint branches by failure name: always retryable, never retryable, and http_unavailable (either).
const transportBranches = (exclude: readonly string[]): JsonSchema[] => {
  const names = Object.keys(TRANSPORT_FAILURES).filter((n) => !exclude.includes(n)) as TransportFailure[];
  const fixed = (retryable: boolean) => obj({
    kind: lit("transport"),
    failure: oneOfValues(names.filter((n) => n !== "http_unavailable" && TRANSPORT_FAILURES[n] === retryable)),
    retryable: lit(retryable),
  });
  return [fixed(true), fixed(false), obj({ kind: lit("transport"), failure: lit("http_unavailable"), retryable: { type: "boolean" } })];
};

const invalidInput = (codes: readonly string[], fields: readonly (string | null)[]): JsonSchema => obj({
  kind: lit("invalid_input"), error: obj({ code: oneOfValues(codes), field: oneOfValues(fields) }),
});
const EMPTY_INVALID = invalidInput(["unknown_field"], [null]);
const SEARCH_INVALID = invalidInput(
  ["input_unreadable", "unknown_field", "missing_field", "wrong_type", "network_required", "network_invalid", "type_invalid",
    "query_invalid", "query_length", "limit_invalid"],
  [null, "type", "network", "q", "limit"],
);
const REF_INVALID = invalidInput(
  ["input_unreadable", "unknown_field", "missing_field", "wrong_type", "network_required", "network_invalid", "type_invalid",
    "key_invalid", "key_reserved", "version_id_invalid"],
  [null, "type", "network", "datasetKey", "datasetVersionId"],
);

const serverBranches = (statuses: readonly ServerStatus[]): JsonSchema[] => [true, false].map((retryable) => obj({
  kind: lit("server"), status: oneOfValues(statuses.filter((s) => SERVER_STATUSES[s] === retryable)), retryable: lit(retryable),
}));
const LOCAL_SERVER = serverBranches(["busy", "response_too_large", "internal_error"]);
const READ_SERVER = serverBranches(["busy", "rate_limited", "response_too_large", "internal_error"]);

const NETWORK_OPERATION = (on: boolean): JsonSchema => obj({ supported: lit(on), reasonCode: lit(on ? null : "not_qualified") });
// Enabled exactly when at least one of the two operations is qualified there.
const NETWORK_CAPABILITY = {
  oneOf: [[false, false], [true, false], [false, true], [true, true]].map(([search, resolve]) => {
    const on = search === true || resolve === true;
    return obj({
      enabled: lit(on), reasonCode: lit(on ? null : "not_qualified"),
      operations: obj({ search: NETWORK_OPERATION(search === true), resolve: NETWORK_OPERATION(resolve === true) }),
    });
  }),
};
const OPERATION_CAPABILITY = obj({ supported: lit(false), reasonCode: lit("not_implemented") });

// The client's own Capabilities value in its construction order, nested unchanged under `client` (R:54,62).
const CLIENT_CAPABILITIES = obj({
  schemaVersion: lit("va.evidence-client.capabilities.v1"),
  client: obj({ name: lit("@veraanchor/evidence-client"), version: lit(CLIENT_VERSION) }),
  verifier: lit(null),
  types: lit(["dataset"]),
  networks: obj({ testnet: NETWORK_CAPABILITY, mainnet: NETWORK_CAPABILITY }),
  operations: obj({ observe: OPERATION_CAPABILITY, report: OPERATION_CAPABILITY }),
  reports: obj({ supported: lit(false), reasonCode: lit("report_unavailable"), missing: lit([...REPORT_MISSING]) }),
  limits: obj({
    searchLimitMin: lit(1), searchLimitMax: lit(20), searchLimitDefault: lit(10), queryMaxUnits: lit(128), datasetKeyMaxUnits: lit(256),
  }),
});

export const SERVER_VERSION_PATTERN = "^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?$";

const CAPABILITIES = obj({
  kind: lit("capabilities"),
  capabilitiesVersion: lit(CAPABILITIES_VERSION),
  server: obj({ name: lit(SERVER_NAME), version: { type: "string", maxLength: 64, pattern: SERVER_VERSION_PATTERN } }),
  client: CLIENT_CAPABILITIES,
  tools: oneOfValues([toolStates(false, false), toolStates(true, false), toolStates(false, true), toolStates(true, true)]),
  limits: lit(LIMITS),
});

const envelopeOf = (version: string) => (
  tool: ToolName, network: JsonSchema, outcomes: readonly JsonSchema[], remedies: readonly Remedy[],
): JsonSchema => obj({
  schemaVersion: lit(version),
  tool: lit(tool),
  network,
  outcome: { oneOf: [...outcomes] },
  remedy: oneOfValues(remedies),
});
const envelope = envelopeOf(RESULT_SCHEMA_VERSION);
const CALL_NETWORK = oneOfValues([...NETWORKS, null]);

// One closed output schema per tool, restricted to that tool's own outcomes (R:70). Tools 4 and 5 are provisional (R#4).
export const OUTPUT_SCHEMAS: { readonly [T in ToolName]: JsonSchema } = deepFreeze({
  "vera.get_capabilities": envelope(
    "vera.get_capabilities", lit(null), [CAPABILITIES, EMPTY_INVALID, ...LOCAL_SERVER], ["fix_arguments", "retry_later", "none"],
  ),
  "vera.search_public_evidence": envelope(
    "vera.search_public_evidence", CALL_NETWORK,
    [SEARCH_RESULTS, DENIED, ...SEARCH_SOURCE, ...transportBranches([]), SEARCH_INVALID, ...READ_SERVER],
    ["fix_arguments", "retry_later", "await_qualification", "none"],
  ),
  "vera.resolve_public_evidence": envelope(
    "vera.resolve_public_evidence", CALL_NETWORK,
    [PUBLICATION_RESOLUTION, DENIED, INCOMPLETE, STALE, ...RESOLVE_SOURCE, ...transportBranches(["list_unavailable"]), REF_INVALID,
      ...READ_SERVER],
    ["fix_arguments", "retry_later", "select_again", "await_qualification", "none"],
  ),
  "vera.verify_public_evidence": envelope(
    "vera.verify_public_evidence", CALL_NETWORK, [VERIFY_UNSUPPORTED, REF_INVALID, ...LOCAL_SERVER],
    ["fix_arguments", "retry_later", "await_qualification", "none"],
  ),
  "vera.build_verification_report": envelope(
    "vera.build_verification_report", CALL_NETWORK, [REPORT_UNSUPPORTED, REF_INVALID, ...LOCAL_SERVER],
    ["fix_arguments", "retry_later", "await_qualification", "none"],
  ),
});

// ---- The handle contract: resolution handles and publication observation ----
//
// A second, separately versioned set of result schemas. A core serves it only when publication observation is enabled for
// a network, which the release build never does (tools.ts OBSERVATION): there every schema above applies unchanged. Under
// it resolve returns a resolutionHandle, and verify takes one and returns Explorer's assertion and the Mirror's
// observation as two separate blocks. The other tools change in nothing but the version they carry.

export const RESULT_SCHEMA_VERSION_V2 = "va.evidence-mcp.result.v2";
export const CAPABILITIES_VERSION_V5 = "va.evidence-mcp.capabilities.v5";
export const OBSERVATION_MODE = "publication_observation";
// The pinned verifier release whose Mirror resolver observes. A test pins it to package.json.
export const VERIFIER = deepFreeze({ name: "@veraanchor/verifier", version: "0.5.1" } as const);

// One handle: 32 random bytes as 43 base64url characters. Any text of this form is admissible; anything else is an
// invalid argument.
export const HANDLE_RANDOM_BYTES = 32;
export const HANDLE_PATTERN = "^[A-Za-z0-9_-]{43}$";
// Fixed lifetime from issuance, never extended, and the two bounds on what one instance retains (05:40).
export const HANDLE_LIMITS = deepFreeze({ ttlMs: 300000, maxEntries: 256, maxBytes: 16777216 } as const);
// The Mirror transport's own limits, restated for capabilities. A test pins them to mirrorTransport.ts.
export const MIRROR_OBSERVATION_LIMITS = deepFreeze({
  maxGetsPerCall: 4, concurrentReads: 2, readTimeoutMs: 3000, responseBytes: 1048576, operationBytes: 2621440,
} as const);

// Literal copies of the client's closed tables, as above; a test pins them to the client source.
export const CHECKED_CLAIMS = Object.freeze([
  "explorer_key_network", "explorer_active_version", "explorer_publication_reference",
  "mirror_message_locator", "mirror_message_digest_length_timestamp", "mirror_transaction_success",
] as const);
export const OBSERVATION_LIMITATIONS = Object.freeze([
  "explorer_claims_only", "mirror_locator_only", "origin_unauthenticated", "freshness_unknown", "no_evidence_replay",
  "no_policy_authority",
] as const);
export const MIRROR_REASONS = deepFreeze({
  conflict: ["MIRROR_MESSAGE_SCOPE_MISMATCH", "MIRROR_TRANSACTION_FAILED"],
  unavailable: [
    "MIRROR_TRANSPORT_UNAVAILABLE", "MIRROR_RATE_LIMITED", "MIRROR_HTTP_UNAVAILABLE", "MIRROR_RESPONSE_TOO_LARGE",
    "MIRROR_RESPONSE_INVALID", "MIRROR_MESSAGE_NOT_FOUND", "MIRROR_MESSAGE_REASSEMBLY_UNAVAILABLE",
    "MIRROR_MESSAGE_TOO_LARGE", "MIRROR_REFERENCE_INVALID", "MIRROR_TRANSACTION_NOT_FOUND",
  ],
} as const);
// Why this server stopped an observation itself. None of these is the Mirror's answer.
export const OBSERVER_STOPS = Object.freeze([
  "scope_invalid", "egress_denied", "operation_limit", "verifier_failed", "inconsistent_result",
] as const);
export type ObserverStop = (typeof OBSERVER_STOPS)[number];

export const VERIFY_INPUT_SCHEMA: JsonSchema = deepFreeze({
  type: "object",
  additionalProperties: false,
  required: ["resolutionHandle", "mode"],
  properties: {
    resolutionHandle: { type: "string", pattern: HANDLE_PATTERN },
    mode: { const: OBSERVATION_MODE },
  },
});

export const UTC_INSTANT_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$";
const UTC_INSTANT = { type: "string", pattern: UTC_INSTANT_PATTERN };
const CONSENSUS_TIMESTAMP_PATTERN = "^[0-9]{1,12}\\.[0-9]{1,9}$";

// Null when observation is not enabled for the network or the instance could not retain another resolution.
const PUBLICATION_RESOLUTION_V2 = obj({
  kind: lit("publication_resolution"),
  observation: RESOLUTION_OBSERVATION,
  resolutionHandle: { type: ["string", "null"], pattern: HANDLE_PATTERN },
});

// What Explorer asserted when the handle's resolution was read, with the time this server received it.
const EXPLORER_ASSERTION = obj({
  source: lit("explorer"),
  status: lit("resolved"),
  reasonCode: lit(null),
  receivedAt: UTC_INSTANT,
  check: lit(NOT_INDEPENDENTLY_CHECKED),
  observation: obj({
    datasetId: DATASET_ID,
    version: DATASET_VERSION,
    datasetFingerprint: FINGERPRINT,
    manifestHash: MANIFEST_HASH,
    publication: VERSION_PUBLICATION,
  }),
});
// What the Mirror reported in this call, under the verifier's own status and reason code. Never the message itself.
const mirrorBranch = (status: string, reasonCode: JsonSchema, observation: JsonSchema): JsonSchema => obj({
  source: lit("mirror"), status: lit(status), reasonCode, receivedAt: UTC_INSTANT, observation,
});
const MIRROR_OBSERVATION = {
  oneOf: [
    mirrorBranch("resolved", lit(null), obj({
      network: NETWORK,
      topicId: TOPIC_ID,
      sequenceNumber: SEQUENCE_NUMBER,
      consensusTimestamp: { type: "string", pattern: CONSENSUS_TIMESTAMP_PATTERN },
      messageSha3_512: { type: "string", pattern: HEX512_PATTERN },
      messageBytes: { type: "integer", minimum: 1, maximum: 1048576 },
      transaction: {
        oneOf: [
          lit(null),
          obj({
            transactionId: { type: "string", pattern: "^0\\.0\\.[0-9]+@[0-9]{1,12}\\.[0-9]{9}$" },
            consensusTimestamp: { type: ["string", "null"], pattern: CONSENSUS_TIMESTAMP_PATTERN },
          }),
        ],
      },
    })),
    mirrorBranch("unavailable", oneOfValues(MIRROR_REASONS.unavailable), lit(null)),
    mirrorBranch("conflict", oneOfValues(MIRROR_REASONS.conflict), lit(null)),
  ],
};
// Explorer's three claims always; the Mirror's two when it resolved; the transaction's when one was looked up.
const CHECKED_CLAIM_LISTS = [3, 5, 6].map((n) => CHECKED_CLAIMS.slice(0, n));
const PUBLICATION_OBSERVATION = obj({
  kind: lit("publication_observation"),
  mode: lit(OBSERVATION_MODE),
  ref: REF,
  explorer: EXPLORER_ASSERTION,
  mirror: MIRROR_OBSERVATION,
  checkedClaims: oneOfValues(CHECKED_CLAIM_LISTS),
  uncheckedClaims: lit([...UNCHECKED_CLAIMS]),
  limitations: lit([...OBSERVATION_LIMITATIONS]),
});

// One outcome for every handle that names no live resolution here: unknown, expired, evicted, of another instance.
const HANDLE_EXPIRED = obj({ kind: lit("handle"), status: lit("handle_expired") });
const OBSERVER_STOPPED = obj({
  kind: lit("observer"), status: lit("stopped"), reasonCode: oneOfValues(OBSERVER_STOPS), retryable: lit(false),
});
const VERIFY_DEADLINE = obj({ kind: lit("transport"), failure: lit("deadline_exceeded"), retryable: lit(true) });
const VERIFY_INVALID = invalidInput(
  ["input_unreadable", "unknown_field", "missing_field", "wrong_type", "handle_invalid", "mode_invalid"],
  [null, "resolutionHandle", "mode"],
);

const OBSERVATION_CAPABILITY = obj({
  mode: lit(OBSERVATION_MODE),
  verifier: lit(VERIFIER),
  networks: obj({
    testnet: { oneOf: [NETWORK_OPERATION(true), NETWORK_OPERATION(false)] },
    mainnet: { oneOf: [NETWORK_OPERATION(true), NETWORK_OPERATION(false)] },
  }),
  handles: lit(HANDLE_LIMITS),
  mirror: lit(MIRROR_OBSERVATION_LIMITS),
});
// The nested client value is still the client's own: it has no observe operation, and says so.
const CAPABILITIES_V5 = obj({
  kind: lit("capabilities"),
  capabilitiesVersion: lit(CAPABILITIES_VERSION_V5),
  server: obj({ name: lit(SERVER_NAME), version: { type: "string", maxLength: 64, pattern: SERVER_VERSION_PATTERN } }),
  client: CLIENT_CAPABILITIES,
  tools: oneOfValues([toolStates(false, true, true), toolStates(true, true, true)]),
  observation: OBSERVATION_CAPABILITY,
  limits: lit(LIMITS),
});

const envelopeV2 = envelopeOf(RESULT_SCHEMA_VERSION_V2);
export const OBSERVATION_OUTPUT_SCHEMAS: { readonly [T in ToolName]: JsonSchema } = deepFreeze({
  "vera.get_capabilities": envelopeV2(
    "vera.get_capabilities", lit(null), [CAPABILITIES_V5, EMPTY_INVALID, ...LOCAL_SERVER], ["fix_arguments", "retry_later", "none"],
  ),
  "vera.search_public_evidence": envelopeV2(
    "vera.search_public_evidence", CALL_NETWORK,
    [SEARCH_RESULTS, DENIED, ...SEARCH_SOURCE, ...transportBranches([]), SEARCH_INVALID, ...READ_SERVER],
    ["fix_arguments", "retry_later", "await_qualification", "none"],
  ),
  "vera.resolve_public_evidence": envelopeV2(
    "vera.resolve_public_evidence", CALL_NETWORK,
    [PUBLICATION_RESOLUTION_V2, DENIED, INCOMPLETE, STALE, ...RESOLVE_SOURCE, ...transportBranches(["list_unavailable"]), REF_INVALID,
      ...READ_SERVER],
    ["fix_arguments", "retry_later", "select_again", "await_qualification", "none"],
  ),
  "vera.verify_public_evidence": envelopeV2(
    "vera.verify_public_evidence", CALL_NETWORK,
    [PUBLICATION_OBSERVATION, HANDLE_EXPIRED, OBSERVER_STOPPED, VERIFY_DEADLINE, VERIFY_INVALID, ...READ_SERVER],
    ["fix_arguments", "retry_later", HANDLE_REMEDY, "none"],
  ),
  "vera.build_verification_report": envelopeV2(
    "vera.build_verification_report", CALL_NETWORK, [REPORT_UNSUPPORTED, REF_INVALID, ...LOCAL_SERVER],
    ["fix_arguments", "retry_later", "await_qualification", "none"],
  ),
});

// ---- Schema check for the keyword subset used above ----

export const SCHEMA_KEYWORDS = Object.freeze([
  "type", "const", "enum", "properties", "required", "additionalProperties", "items", "minItems", "maxItems",
  "minLength", "maxLength", "pattern", "minimum", "maximum", "oneOf", "default",
] as const);

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameJson(a[i], b[i])) return false;
    return true;
  }
  if (!isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) if (!Object.hasOwn(b, k) || !sameJson(a[k], b[k])) return false;
  return true;
}

function isType(type: unknown, v: unknown): boolean {
  switch (type) {
    case "object": return isPlain(v);
    case "array": return Array.isArray(v);
    case "string": return typeof v === "string";
    case "integer": return typeof v === "number" && Number.isInteger(v);
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "boolean": return typeof v === "boolean";
    case "null": return v === null;
    default: return false;
  }
}

// Own enumerable data members only. Null when the object has a symbol key, an accessor or a hidden member.
function dataMembers(v: object): Map<string, unknown> | null {
  const out = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key !== "string") return null;
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (d === undefined || !("value" in d) || d.enumerable !== true) return null;
    out.set(key, d.value);
  }
  return out;
}

function check(schema: unknown, v: unknown): boolean {
  if (!isPlain(schema)) return false;
  for (const k of Object.keys(schema)) if (!(SCHEMA_KEYWORDS as readonly string[]).includes(k)) return false;
  const s = schema;
  if ("type" in s && !(Array.isArray(s.type) ? s.type.some((t) => isType(t, v)) : isType(s.type, v))) return false;
  if ("const" in s && !sameJson(s.const, v)) return false;
  if ("enum" in s && !(Array.isArray(s.enum) && s.enum.some((e) => sameJson(e, v)))) return false;
  if ("oneOf" in s && !(Array.isArray(s.oneOf) && s.oneOf.filter((b) => check(b, v)).length === 1)) return false;
  if (typeof v === "string") {
    // Length keywords count code points, as JSON Schema defines them (R:66).
    if ("minLength" in s || "maxLength" in s) {
      let points = 0;
      for (const _ of v) points++;
      if (typeof s.minLength === "number" && points < s.minLength) return false;
      if (typeof s.maxLength === "number" && points > s.maxLength) return false;
    }
    if ("pattern" in s && !(typeof s.pattern === "string" && new RegExp(s.pattern, "u").test(v))) return false;
  }
  if (typeof v === "number") {
    if (typeof s.minimum === "number" && v < s.minimum) return false;
    if (typeof s.maximum === "number" && v > s.maximum) return false;
  }
  if (Array.isArray(v)) {
    if (typeof s.minItems === "number" && v.length < s.minItems) return false;
    if (typeof s.maxItems === "number" && v.length > s.maxItems) return false;
    if ("items" in s) for (let i = 0; i < v.length; i++) if (!Object.hasOwn(v, i) || !check(s.items, v[i])) return false;
  }
  if (isPlain(v) && ("properties" in s || "required" in s || "additionalProperties" in s)) {
    // Only closed objects exist in this package; an open or half-specified object schema never passes.
    if (!isPlain(s.properties) || s.additionalProperties !== false) return false;
    const members = dataMembers(v);
    if (members === null) return false;
    const required = s.required === undefined ? [] : s.required;
    if (!Array.isArray(required)) return false;
    for (const r of required) if (typeof r !== "string" || !members.has(r)) return false;
    for (const [key, value] of members) {
      if (!Object.hasOwn(s.properties, key) || !check(s.properties[key], value)) return false;
    }
  }
  return true;
}

// True when value satisfies schema. Never coerces, inserts defaults, strips keys, invokes getters or loads anything.
// A schema using a keyword outside SCHEMA_KEYWORDS, or a value that cannot be read, is a failure, not an exception.
export function conforms(schema: JsonSchema, value: unknown): boolean {
  try {
    return check(schema, value);
  } catch {
    return false;
  }
}
