// Normalized tool outcomes (S:75-106, R:58-72). Everything the injected client returns is untrusted here: it is
// rebuilt field by field from an allowlist, in contract order, then checked against the tool's closed output schema
// and the runtime bindings below. Evidence strings are copied as inert data and never read for meaning.
// The release contract projects no receipt time; an observation under the handle contract carries the two times it is
// given. No clock, randomness or locale formatting is used here.
import type { JsonSchema, Network, ObserverStop, Remedy, ServerStatus, ToolName } from "./schemas.ts";
import {
  CAPABILITIES_VERSION, CAPABILITIES_VERSION_V5, conforms, deepFreeze, HANDLE_LIMITS, HANDLE_REMEDY, LIMITS,
  MIRROR_OBSERVATION_LIMITS, NOT_INDEPENDENTLY_CHECKED, OBSERVATION_MODE, OBSERVATION_OUTPUT_SCHEMAS, OUTPUT_SCHEMAS,
  REPORT_MISSING, RESULT_SCHEMA_VERSION, RESULT_SCHEMA_VERSION_V2, SERVER_STATUSES, toolStates, TRANSPORT_FAILURES,
  UTC_INSTANT_PATTERN, utf8Bytes, VERIFIER, VERIFY_MISSING,
} from "./schemas.ts";

export interface Outcome {
  readonly kind: string;
  readonly [field: string]: unknown;
}

// One generation of the result contract: the version every envelope carries, and each tool's closed output schema.
export interface Contract {
  readonly version: typeof RESULT_SCHEMA_VERSION | typeof RESULT_SCHEMA_VERSION_V2;
  readonly schemas: { readonly [T in ToolName]: JsonSchema };
}
// Served by a core without publication observation.
export const RELEASE_CONTRACT: Contract = Object.freeze({ version: RESULT_SCHEMA_VERSION, schemas: OUTPUT_SCHEMAS });
// Resolution handles and publication observation. Served only by a core built with observation enabled (tools.ts).
export const HANDLE_CONTRACT: Contract = Object.freeze({ version: RESULT_SCHEMA_VERSION_V2, schemas: OBSERVATION_OUTPUT_SCHEMAS });

export interface Envelope {
  readonly schemaVersion: Contract["version"];
  readonly tool: ToolName;
  readonly network: Network | null;
  readonly outcome: Outcome;
  readonly remedy: Remedy;
}

export interface ToolResult {
  readonly structuredContent: Envelope;
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
  readonly isError: boolean;
}

// What the validated request fixed. Outputs are bound to it; nothing in a client reply can widen it.
export interface RequestBinding {
  readonly network: Network | null;
  readonly datasetKey: string | null;
  readonly datasetVersionId: string | null;
  readonly limit: number | null;
}

export const UNBOUND: RequestBinding = Object.freeze({ network: null, datasetKey: null, datasetVersionId: null, limit: null });

// ---- Locally built outcomes ----

export const serverOutcome = (status: ServerStatus): Outcome => ({ kind: "server", status, retryable: SERVER_STATUSES[status] });
export const invalidInputOutcome = (code: unknown, field: unknown): Outcome => ({ kind: "invalid_input", error: { code, field } });
export const deniedOutcome = (reasonCode: "network_disabled" | "operation_disabled"): Outcome => (
  { kind: "client", status: "denied", reasonCode, missing: [] }
);
export const verifyUnsupportedOutcome = (): Outcome => (
  { kind: "client", status: "unsupported", reasonCode: "operation_unsupported", missing: [...VERIFY_MISSING] }
);
export const reportUnavailableOutcome = (): Outcome => (
  { kind: "client", status: "unsupported", reasonCode: "report_unavailable", missing: [...REPORT_MISSING] }
);
// The same value as client expiry (R:78).
export const deadlineOutcome = (): Outcome => ({ kind: "transport", failure: "deadline_exceeded", retryable: true });
// The handle names no live resolution in this instance. One value, whatever the reason (05 rows 45, 47, 49).
export const handleExpiredOutcome = (): Outcome => ({ kind: "handle", status: "handle_expired" });
// This server stopped the observation itself. Never the Mirror's word.
export const observerStoppedOutcome = (reasonCode: ObserverStop): Outcome => (
  { kind: "observer", status: "stopped", reasonCode, retryable: false }
);

// ---- Allowlist reading of untrusted values ----

const BAD = Symbol("bad");

// Own enumerable data property, read without invoking a getter.
function own(o: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, key);
  if (d === undefined || !("value" in d) || d.enumerable !== true) throw BAD;
  return d.value;
}

function member(o: unknown, key: string): unknown {
  if (o === null || typeof o !== "object" || Array.isArray(o)) throw BAD;
  return own(o, key);
}

// A JSON scalar, or nothing. Objects and functions never pass through a scalar position.
function scalar(o: unknown, key: string): string | number | boolean | null {
  const v = member(o, key);
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  throw BAD;
}

function list(o: unknown, key: string, max: number): unknown[] {
  const v = member(o, key);
  if (!Array.isArray(v) || v.length > max) throw BAD;
  const out: unknown[] = [];
  for (let i = 0; i < v.length; i++) out.push(own(v, String(i)));
  return out;
}

function strings(o: unknown, key: string, max: number): string[] {
  return list(o, key, max).map((v) => {
    if (typeof v !== "string") throw BAD;
    return v;
  });
}

function ref(o: unknown): Record<string, unknown> {
  return {
    type: scalar(o, "type"), network: scalar(o, "network"), datasetKey: scalar(o, "datasetKey"),
    datasetVersionId: scalar(o, "datasetVersionId"),
  };
}

function rebuild(raw: unknown): Outcome {
  const kind = member(raw, "kind");
  switch (kind) {
    case "search_results":
      return {
        kind,
        network: scalar(raw, "network"),
        candidates: list(raw, "candidates", LIMITS.searchLimitMax).map((c) => ({
          ref: ref(member(c, "ref")), title: scalar(c, "title"), explorerUrl: scalar(c, "explorerUrl"), check: scalar(c, "check"),
        })),
        hasMore: scalar(raw, "hasMore"),
        excluded: scalar(raw, "excluded"),
        check: scalar(raw, "check"),
        limitations: strings(raw, "limitations", 16),
      };
    case "publication_resolution": {
      const o = member(raw, "observation");
      const p = member(o, "publication");
      return {
        kind,
        observation: {
          kind: scalar(o, "kind"), source: scalar(o, "source"), mode: scalar(o, "mode"), ref: ref(member(o, "ref")),
          datasetId: scalar(o, "datasetId"), version: scalar(o, "version"), datasetFingerprint: scalar(o, "datasetFingerprint"),
          manifestHash: scalar(o, "manifestHash"),
          publication: publication(p),
          check: scalar(o, "check"), uncheckedClaims: strings(o, "uncheckedClaims", 16), limitations: strings(o, "limitations", 16),
        },
      };
    }
    case "client":
      return { kind, status: scalar(raw, "status"), reasonCode: scalar(raw, "reasonCode"), missing: strings(raw, "missing", 8) };
    case "source":
      return {
        kind, source: scalar(raw, "source"), layer: scalar(raw, "layer"), status: scalar(raw, "status"),
        reasonCode: scalar(raw, "reasonCode"),
      };
    case "transport":
      return { kind, failure: scalar(raw, "failure"), retryable: scalar(raw, "retryable") };
    case "invalid_input": {
      const e = member(raw, "error");
      return { kind, error: { code: scalar(e, "code"), field: scalar(e, "field") } };
    }
    default:
      // Includes `cancelled` and anything unknown: neither is ever emitted (S:95).
      throw BAD;
  }
}

// A fresh allowlisted copy of a client outcome, or null when it does not have a known shape.
// Unknown members are dropped; getters, symbols, functions and nested surprises are refused.
export function projectClientOutcome(raw: unknown): Outcome | null {
  try {
    return rebuild(raw);
  } catch {
    return null;
  }
}

const isUtcInstant = (v: unknown): v is string => conforms({ type: "string", pattern: UTC_INSTANT_PATTERN }, v);

// When the client received a resolution it returned, or null when the reply carries no such time. The one member of a
// reply that the outcome above leaves out: it is kept with a resolution handle and never placed in a resolve result.
export function projectReceiptTime(raw: unknown): string | null {
  try {
    const receipt = member(raw, "receipt");
    const at = scalar(receipt, "receivedAt");
    return scalar(receipt, "source") === "explorer" && isUtcInstant(at) ? at : null;
  } catch {
    return null;
  }
}

function publication(p: unknown): Record<string, unknown> {
  return {
    network: scalar(p, "network"), entityKind: scalar(p, "entityKind"), entityId: scalar(p, "entityId"),
    topicId: scalar(p, "topicId"), sequenceNumber: scalar(p, "sequenceNumber"), messageId: scalar(p, "messageId"),
    transactionId: scalar(p, "transactionId"),
  };
}

// The publication-observation outcome from the client's own two-source snapshot, rebuilt by allowlist like every other
// client value. The two times are this server's: when Explorer's assertion was received, at resolution, and when the
// Mirror's answer was, in this call. Null when the snapshot has another shape or a time is not one.
export function projectObservation(raw: unknown, explorerReceivedAt: unknown, mirrorReceivedAt: unknown): Outcome | null {
  try {
    if (!isUtcInstant(explorerReceivedAt) || !isUtcInstant(mirrorReceivedAt)) return null;
    const e = member(raw, "explorer");
    const eo = member(e, "observation");
    const m = member(raw, "mirror");
    const mo = member(m, "observation");
    const tx = mo === null ? null : member(mo, "transaction");
    return {
      kind: "publication_observation",
      mode: scalar(raw, "mode"),
      ref: ref(member(raw, "ref")),
      explorer: {
        source: scalar(e, "source"), status: scalar(e, "status"), reasonCode: scalar(e, "reasonCode"),
        receivedAt: explorerReceivedAt, check: NOT_INDEPENDENTLY_CHECKED,
        observation: {
          datasetId: scalar(eo, "datasetId"), version: scalar(eo, "version"), datasetFingerprint: scalar(eo, "datasetFingerprint"),
          manifestHash: scalar(eo, "manifestHash"), publication: publication(member(eo, "publication")),
        },
      },
      mirror: {
        source: scalar(m, "source"), status: scalar(m, "status"), reasonCode: scalar(m, "reasonCode"), receivedAt: mirrorReceivedAt,
        observation: mo === null ? null : {
          network: scalar(mo, "network"), topicId: scalar(mo, "topicId"), sequenceNumber: scalar(mo, "sequenceNumber"),
          consensusTimestamp: scalar(mo, "consensusTimestamp"), messageSha3_512: scalar(mo, "messageSha3_512"),
          messageBytes: scalar(mo, "messageBytes"),
          transaction: tx === null ? null : { transactionId: scalar(tx, "transactionId"), consensusTimestamp: scalar(tx, "consensusTimestamp") },
        },
      },
      checkedClaims: strings(raw, "checkedClaims", 8),
      uncheckedClaims: strings(raw, "uncheckedClaims", 16),
      limitations: strings(raw, "limitations", 16),
    };
  } catch {
    return null;
  }
}

function operationCapability(o: unknown): { supported: unknown; reasonCode: unknown } {
  return { supported: scalar(o, "supported"), reasonCode: scalar(o, "reasonCode") };
}
function networkCapability(o: unknown) {
  const ops = member(o, "operations");
  return {
    enabled: scalar(o, "enabled"), reasonCode: scalar(o, "reasonCode"),
    operations: { search: operationCapability(member(ops, "search")), resolve: operationCapability(member(ops, "resolve")) },
  };
}

// The capabilities outcome (S:84, R:54): injected build identity, the client's own Capabilities in its construction
// order, tool states in list order, derived from those capabilities, and the closed limits object. Null when the client
// value has another shape. With `observation`, the networks on which publication observation is enabled, it is the
// handle contract's v5 value instead: the same members, the verify tool available, and what observation is bound to.
export function projectCapabilities(
  identity: unknown, rawClient: unknown, observation: { readonly [N in Network]: boolean } | null = null,
): Outcome | null {
  try {
    const c = member(rawClient, "client");
    const n = member(rawClient, "networks");
    const ops = member(rawClient, "operations");
    const r = member(rawClient, "reports");
    const l = member(rawClient, "limits");
    const networks = { testnet: networkCapability(member(n, "testnet")), mainnet: networkCapability(member(n, "mainnet")) };
    const anywhere = (op: "search" | "resolve"): boolean => (
      networks.testnet.operations[op].supported === true || networks.mainnet.operations[op].supported === true
    );
    const observes = (n: Network): { supported: boolean; reasonCode: string | null } => (
      observation?.[n] === true ? { supported: true, reasonCode: null } : { supported: false, reasonCode: "not_qualified" }
    );
    const observing = observation === null ? {} : {
      observation: {
        mode: OBSERVATION_MODE, verifier: { ...VERIFIER }, networks: { testnet: observes("testnet"), mainnet: observes("mainnet") },
        handles: { ...HANDLE_LIMITS }, mirror: { ...MIRROR_OBSERVATION_LIMITS },
      },
    };
    return {
      kind: "capabilities",
      capabilitiesVersion: observation === null ? CAPABILITIES_VERSION : CAPABILITIES_VERSION_V5,
      server: { name: scalar(identity, "name"), version: scalar(identity, "version") },
      client: {
        schemaVersion: scalar(rawClient, "schemaVersion"),
        client: { name: scalar(c, "name"), version: scalar(c, "version") },
        verifier: scalar(rawClient, "verifier"),
        types: strings(rawClient, "types", 4),
        networks,
        operations: { observe: operationCapability(member(ops, "observe")), report: operationCapability(member(ops, "report")) },
        reports: { supported: scalar(r, "supported"), reasonCode: scalar(r, "reasonCode"), missing: strings(r, "missing", 8) },
        limits: {
          searchLimitMin: scalar(l, "searchLimitMin"), searchLimitMax: scalar(l, "searchLimitMax"),
          searchLimitDefault: scalar(l, "searchLimitDefault"), queryMaxUnits: scalar(l, "queryMaxUnits"),
          datasetKeyMaxUnits: scalar(l, "datasetKeyMaxUnits"),
        },
      },
      tools: toolStates(anywhere("search"), anywhere("resolve"), observation !== null).map((t) => ({ name: t.name, state: t.state })),
      ...observing,
      limits: { ...LIMITS },
    };
  } catch {
    return null;
  }
}

// ---- Derived fields (S:82-94) ----

type Fields = Record<string, unknown>;

export function isErrorFor(outcome: Outcome): boolean {
  const o = outcome as Fields;
  switch (o.kind) {
    // A completed observation is a result whatever the Mirror reported: its status is in the Mirror's own block.
    case "capabilities": case "search_results": case "publication_resolution": case "publication_observation": return false;
    case "client": return o.status !== "incomplete";
    case "source": return o.status === "unavailable" || o.reasonCode === "page_inconsistent";
    default: return true;
  }
}

export function remedyFor(outcome: Outcome): Remedy {
  const o = outcome as Fields;
  if (o.kind === "invalid_input") return "fix_arguments";
  if (o.kind === "handle") return HANDLE_REMEDY;
  if ((o.kind === "transport" || o.kind === "server") && o.retryable === true) return "retry_later";
  if (o.kind === "client") {
    if (o.status === "stale_reference") return "select_again";
    if (o.status === "unsupported") return "await_qualification";
    if (o.status === "denied" && (o.reasonCode === "network_disabled" || o.reasonCode === "operation_disabled")) {
      return "await_qualification";
    }
  }
  return "none";
}

// ---- Runtime bindings the schema cannot express (R:71) ----

const RESERVED_KEYS: readonly string[] = Object.freeze(["metrics", "__proto__", "constructor", "prototype"]);
export const TITLE_MAX_UNITS = 256;

// Active web page for a key on a network, derived here and never taken from a reply.
export function explorerWebUrl(network: Network, datasetKey: string): string {
  return `https://veraanchor.com/datasets/${encodeURIComponent(datasetKey)}?network=${network}`;
}

// Well-formed UTF-16 with no C0, DEL, C1 or bidirectional control.
function isInertText(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return false;
    if (c === 0x061c || c === 0x200e || c === 0x200f) return false;
    if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function bindingsHold(tool: ToolName, envelopeNetwork: Network | null, o: Fields, bound: RequestBinding): boolean {
  if (o.kind === "invalid_input") return envelopeNetwork === null;
  if (o.kind === "server") return envelopeNetwork === bound.network;
  if (tool === "vera.get_capabilities") return envelopeNetwork === null && bound.network === null;
  // Nothing of a resolution accompanies a handle that names none, nor a deadline that passed on a handle call: either
  // would tell a caller whether the handle exists.
  if (o.kind === "handle") return envelopeNetwork === null && bound.network === null;
  if (tool === "vera.verify_public_evidence" && o.kind === "transport") return envelopeNetwork === null && bound.network === null;
  if (envelopeNetwork === null || envelopeNetwork !== bound.network) return false;
  if (o.kind === "transport") {
    return o.failure === "http_unavailable" || TRANSPORT_FAILURES[o.failure as keyof typeof TRANSPORT_FAILURES] === o.retryable;
  }
  if (o.kind === "search_results") {
    const candidates = o.candidates as Fields[];
    if (o.network !== envelopeNetwork || bound.limit === null || candidates.length > bound.limit) return false;
    const seen = new Set<string>();
    const versions = new Set<string>();
    for (const c of candidates) {
      const r = c.ref as Fields;
      const key = r.datasetKey as string;
      const version = r.datasetVersionId as string;
      if (r.network !== envelopeNetwork || seen.has(key) || RESERVED_KEYS.includes(key) || key.includes("..")) return false;
      // One version belongs to one Dataset. The same version UUID under two keys is a contradiction, and the
      // whole page is refused rather than repaired by picking one of them.
      if (versions.has(version)) return false;
      seen.add(key);
      versions.add(version);
      if (c.explorerUrl !== explorerWebUrl(envelopeNetwork, key)) return false;
      if (c.title !== null && ((c.title as string).length > TITLE_MAX_UNITS || !isInertText(c.title as string))) return false;
    }
    return true;
  }
  if (o.kind === "publication_resolution") {
    const obs = o.observation as Fields;
    const r = obs.ref as Fields;
    const p = obs.publication as Fields;
    // Exact request identity: no other version, key or network is ever adopted.
    if (r.network !== envelopeNetwork || r.datasetKey !== bound.datasetKey || r.datasetVersionId !== bound.datasetVersionId) return false;
    if (p.network !== envelopeNetwork || p.entityId !== bound.datasetVersionId) return false;
    return p.messageId === `${String(p.sequenceNumber)}@${String(p.topicId)}`;
  }
  if (o.kind === "publication_observation") {
    const r = o.ref as Fields;
    const p = ((o.explorer as Fields).observation as Fields).publication as Fields;
    const m = o.mirror as Fields;
    const seen = m.observation as Fields | null;
    // The resolution the handle was issued for, and no other: `bound` is that snapshot's identity.
    if (r.network !== envelopeNetwork || r.datasetKey !== bound.datasetKey || r.datasetVersionId !== bound.datasetVersionId) return false;
    if (p.network !== envelopeNetwork || p.entityId !== bound.datasetVersionId) return false;
    if (p.messageId !== `${String(p.sequenceNumber)}@${String(p.topicId)}`) return false;
    // The Mirror's facts are of exactly Explorer's locator, and a transaction is reported exactly when one was named.
    if (seen !== null) {
      if (seen.network !== envelopeNetwork || seen.topicId !== p.topicId || seen.sequenceNumber !== p.sequenceNumber) return false;
      if ((seen.transaction === null) !== (p.transactionId === null)) return false;
    }
    const claims = seen === null ? 3 : seen.transaction === null ? 5 : 6;
    return (m.status === "resolved") === (seen !== null) && (o.checkedClaims as unknown[]).length === claims;
  }
  return true;
}

// ---- Envelope and result ----

function tryBuild(tool: ToolName, bound: RequestBinding, outcome: Outcome, contract: Contract): ToolResult | null {
  try {
    const schema = contract.schemas[tool];
    const network = outcome.kind === "invalid_input" ? null : bound.network;
    const structuredContent: Envelope = {
      schemaVersion: contract.version, tool, network, outcome, remedy: remedyFor(outcome),
    };
    if (!conforms(schema, structuredContent)) return null;
    if (!bindingsHold(tool, network, outcome as Fields, bound)) return null;
    // Compact ECMAScript serialization. The text copy is validated too, so the two representations cannot drift.
    const text = JSON.stringify(structuredContent);
    const reread: unknown = JSON.parse(text);
    if (!conforms(schema, reread) || JSON.stringify(reread) !== text) return null;
    return deepFreeze({ structuredContent, content: [{ type: "text" as const, text }] as const, isError: isErrorFor(outcome) });
  } catch {
    return null;
  }
}

// The result for one outcome. A value that fails its schema or bindings is replaced by a fresh server/internal_error
// and never exposed. Null only when that replacement fails too; the caller then answers with fixed RPC -32603 (R:72).
export function buildResult(tool: ToolName, bound: RequestBinding, outcome: Outcome, contract: Contract = RELEASE_CONTRACT): ToolResult | null {
  return tryBuild(tool, bound, outcome, contract) ?? tryBuild(tool, bound, serverOutcome("internal_error"), contract);
}

export const resultBytes = (result: ToolResult): number => utf8Bytes(JSON.stringify(result));

// The fixed replacement for a result that does not fit the outbound bound. Never truncated JSON (R:87).
export function tooLargeResult(result: ToolResult): ToolResult | null {
  const { tool, network, schemaVersion } = result.structuredContent;
  // Under the contract the result was built for, so the replacement carries the same version.
  const contract = schemaVersion === HANDLE_CONTRACT.version ? HANDLE_CONTRACT : RELEASE_CONTRACT;
  return buildResult(tool, { ...UNBOUND, network }, serverOutcome("response_too_large"), contract);
}

// result when both representations fit maxBytes, else the replacement, else null (still too large: fail closed).
// The final frame is measured again by the frame guard, which also counts the RPC envelope.
export function boundResult(result: ToolResult, maxBytes: number = LIMITS.outboundBytes): ToolResult | null {
  if (resultBytes(result) <= maxBytes) return result;
  const replacement = tooLargeResult(result);
  return replacement !== null && resultBytes(replacement) <= maxBytes ? replacement : null;
}
