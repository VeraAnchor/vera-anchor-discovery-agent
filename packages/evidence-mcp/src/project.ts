// Normalized tool outcomes (S:75-106, R:58-72). Everything the injected client returns is untrusted here: it is
// rebuilt field by field from an allowlist, in contract order, then checked against the tool's closed output schema
// and the runtime bindings below. Evidence strings are copied as inert data and never read for meaning.
// No receipt time is projected and no clock, randomness or locale formatting is used.
import type { JsonSchema, Network, Remedy, ServerStatus, ToolName } from "./schemas.ts";
import {
  CAPABILITIES_VERSION, conforms, deepFreeze, LIMITS, OUTPUT_SCHEMAS, REPORT_MISSING, RESULT_SCHEMA_VERSION, SERVER_STATUSES,
  toolStates, TRANSPORT_FAILURES, utf8Bytes, VERIFY_MISSING,
} from "./schemas.ts";

export interface Outcome {
  readonly kind: string;
  readonly [field: string]: unknown;
}

export interface Envelope {
  readonly schemaVersion: typeof RESULT_SCHEMA_VERSION;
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
          publication: {
            network: scalar(p, "network"), entityKind: scalar(p, "entityKind"), entityId: scalar(p, "entityId"),
            topicId: scalar(p, "topicId"), sequenceNumber: scalar(p, "sequenceNumber"), messageId: scalar(p, "messageId"),
            transactionId: scalar(p, "transactionId"),
          },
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
// value has another shape.
export function projectCapabilities(identity: unknown, rawClient: unknown): Outcome | null {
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
    return {
      kind: "capabilities",
      capabilitiesVersion: CAPABILITIES_VERSION,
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
      tools: toolStates(anywhere("search"), anywhere("resolve")).map((t) => ({ name: t.name, state: t.state })),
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
    case "capabilities": case "search_results": case "publication_resolution": return false;
    case "client": return o.status !== "incomplete";
    case "source": return o.status === "unavailable" || o.reasonCode === "page_inconsistent";
    default: return true;
  }
}

export function remedyFor(outcome: Outcome): Remedy {
  const o = outcome as Fields;
  if (o.kind === "invalid_input") return "fix_arguments";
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
  return true;
}

// ---- Envelope and result ----

function tryBuild(tool: ToolName, bound: RequestBinding, outcome: Outcome, schema: JsonSchema): ToolResult | null {
  try {
    const network = outcome.kind === "invalid_input" ? null : bound.network;
    const structuredContent: Envelope = {
      schemaVersion: RESULT_SCHEMA_VERSION, tool, network, outcome, remedy: remedyFor(outcome),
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
export function buildResult(tool: ToolName, bound: RequestBinding, outcome: Outcome): ToolResult | null {
  const schema = OUTPUT_SCHEMAS[tool];
  return tryBuild(tool, bound, outcome, schema) ?? tryBuild(tool, bound, serverOutcome("internal_error"), schema);
}

export const resultBytes = (result: ToolResult): number => utf8Bytes(JSON.stringify(result));

// The fixed replacement for a result that does not fit the outbound bound. Never truncated JSON (R:87).
export function tooLargeResult(result: ToolResult): ToolResult | null {
  const { tool, network } = result.structuredContent;
  return buildResult(tool, { ...UNBOUND, network }, serverOutcome("response_too_large"));
}

// result when both representations fit maxBytes, else the replacement, else null (still too large: fail closed).
// The final frame is measured again by the frame guard, which also counts the RPC envelope.
export function boundResult(result: ToolResult, maxBytes: number = LIMITS.outboundBytes): ToolResult | null {
  if (resultBytes(result) <= maxBytes) return result;
  const replacement = tooLargeResult(result);
  return replacement !== null && resultBytes(replacement) <= maxBytes ? replacement : null;
}
