// Explorer HTTP boundary (03:47-59, 05:49-65). The client builds every request; a trusted, host-supplied
// transport performs exactly one bounded GET and returns the raw response for gating here.
// Transport requirements the client cannot enforce itself: HTTPS 443 to the fixed origin only, public-address
// and TLS-name checks, redirect "error", credentials omitted, no ambient headers or cookies, decoded-body
// abort at maxResponseBytes, timeoutMs per read, AbortSignal propagation through DNS, connect and body.
// On abort the transport must stop reading, release its resources and settle at once. The client waits for send to
// settle before reporting cancelled, so that outcome never hides a read that is still running. That wait ends at the
// client's own deadline: deadline_exceeded says a transport that ignores the abort may still be running.
import type { Network } from "./contracts.ts";
import type { Deadline } from "./deadline.ts";
import { raceDeadline } from "./deadline.ts";
import { deepFreeze } from "./internal.ts";
import { decodeTokenJson } from "./json.ts";

export const EXPLORER_API_ORIGIN = "https://explorer.veraanchor.com";
export const EXPLORER_WEB_ORIGIN = "https://veraanchor.com";
export const EXPLORER_MAX_RESPONSE_BYTES = 524_288;
export const EXPLORER_TIMEOUT_MS = 3000;
// Client-owned bound on one operation, whatever the transport does. Whole milliseconds.
export const EXPLORER_DEADLINE_MS = Object.freeze({ min: 100, max: 30_000, default: 10_000 } as const);
export const HEADER_LIMITS = Object.freeze({ count: 128, nameUnits: 256, valueUnits: 8192 } as const);
export const NETWORK_HEADER = "x-hedera-network";

export type ExplorerOperation = "search" | "detail";

// Closed request handed to the transport. No caller-controlled origin, path, headers or credentials.
export interface ExplorerHttpRequest {
  readonly operation: ExplorerOperation;
  readonly method: "GET";
  readonly url: string;
  readonly accept: "application/json";
  readonly network: Network;
  readonly maxResponseBytes: typeof EXPLORER_MAX_RESPONSE_BYTES;
  // At most EXPLORER_TIMEOUT_MS and never more than what is left of the client's deadline.
  readonly timeoutMs: number;
}

export type ExplorerHttpTransportFailure =
  | "timeout" | "cancelled" | "too_large" | "redirect_denied" | "origin_denied" | "address_denied" | "tls_failed"
  | "connection_failed";

// Exact response as received. Headers keep wire order and duplicates. Body is the full decoded body, bounded.
export type ExplorerHttpResponse =
  | {
    readonly kind: "response";
    readonly status: number;
    readonly headers: readonly (readonly [string, string])[];
    readonly body: Uint8Array;
    readonly finalUrl: string;
    readonly redirected: boolean;
  }
  | { readonly kind: "failure"; readonly failure: ExplorerHttpTransportFailure };

export interface ExplorerHttpTransport {
  send(request: ExplorerHttpRequest, signal: AbortSignal): Promise<ExplorerHttpResponse>;
}

// Transport-layer failure classes and whether each can be retryable. They carry no upstream data (error bodies are
// dropped). connection_failed is the transport's typed transient failure; transport_failed is an untyped throw.
// http_unavailable is retryable only for the statuses in TRANSIENT_STATUS. timeout is reported by the transport or by
// status 408 or 504; deadline_exceeded is the client's own deadline elapsing before the transport produced a
// publishable terminal result, and no transport reply can produce it.
export const TRANSPORT_FAILURES = Object.freeze({
  timeout: true, rate_limited: true, http_unavailable: true, connection_failed: true, transport_failed: false,
  list_unavailable: false, upstream_denied: false, upstream_rejected: false, unexpected_status: false, redirect_denied: false,
  final_url_mismatch: false, response_too_large: false, egress_denied: false, response_malformed: false,
  media_type_invalid: false, encoding_invalid: false, json_invalid: false, deadline_exceeded: true,
} as const);
export type TransportFailure = keyof typeof TRANSPORT_FAILURES;

export interface TransportOutcome {
  readonly kind: "transport";
  readonly failure: TransportFailure;
  // True only where a later, caller-initiated attempt may succeed (03:59). The client never retries.
  readonly retryable: boolean;
}

export function transportOutcome(failure: TransportFailure, retryable: boolean = TRANSPORT_FAILURES[failure]): TransportOutcome {
  return deepFreeze({ kind: "transport" as const, failure, retryable });
}

export function searchUrl(network: Network, q: string, limit: number): string {
  const p = new URLSearchParams();
  p.append("network", network);
  p.append("q", q);
  p.append("visibility", "public");
  p.append("limit", String(limit));
  return `${EXPLORER_API_ORIGIN}/v1/datasets?${p.toString()}`;
}

export function detailUrl(network: Network, datasetKey: string): string {
  return `${EXPLORER_API_ORIGIN}/v1/datasets/${encodeURIComponent(datasetKey)}?network=${network}`;
}

// Active web page for a key on a network (03:49). Opens the active manifest, never a pinned version.
export function explorerWebUrl(network: Network, datasetKey: string): string {
  return `${EXPLORER_WEB_ORIGIN}/datasets/${encodeURIComponent(datasetKey)}?network=${network}`;
}

export function buildRequest(operation: ExplorerOperation, network: Network, url: string, remainingMs: number): ExplorerHttpRequest {
  return deepFreeze({
    operation, method: "GET" as const, url, accept: "application/json" as const, network,
    maxResponseBytes: EXPLORER_MAX_RESPONSE_BYTES, timeoutMs: Math.min(EXPLORER_TIMEOUT_MS, remainingMs),
  });
}

const FAILURE_MAP: Readonly<Record<ExplorerHttpTransportFailure, TransportFailure | "cancelled">> = Object.freeze({
  timeout: "timeout", cancelled: "cancelled", too_large: "response_too_large", redirect_denied: "redirect_denied",
  origin_denied: "egress_denied", address_denied: "egress_denied", tls_failed: "egress_denied", connection_failed: "connection_failed",
});

const MEDIA_TYPE = /^application\/json(?:;[ \t]*charset=(?:"utf-8"|utf-8))?$/i;

function ownData(o: object, key: string): { ok: true; value: unknown } | { ok: false } {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d !== undefined && "value" in d && d.enumerable === true ? { ok: true, value: d.value } : { ok: false };
}

interface RawResponse {
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array;
  readonly finalUrl: unknown;
  readonly redirected: unknown;
}

// Copies a transport reply into client-owned values without invoking getters. Null when malformed.
function copyResponse(value: unknown): RawResponse | { failure: ExplorerHttpTransportFailure } | null {
  try {
    if (value === null || typeof value !== "object") return null;
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const kind = ownData(value, "kind");
    if (!kind.ok) return null;
    if (kind.value === "failure") {
      const keys = Reflect.ownKeys(value);
      const f = ownData(value, "failure");
      if (keys.length !== 2 || !f.ok || typeof f.value !== "string" || !Object.hasOwn(FAILURE_MAP, f.value)) return null;
      return { failure: f.value as ExplorerHttpTransportFailure };
    }
    if (kind.value !== "response") return null;
    const fields = ["kind", "status", "headers", "body", "finalUrl", "redirected"];
    const keys = Reflect.ownKeys(value);
    if (keys.length !== fields.length || !keys.every((k) => typeof k === "string" && fields.includes(k))) return null;
    const status = ownData(value, "status");
    const headers = ownData(value, "headers");
    const body = ownData(value, "body");
    const finalUrl = ownData(value, "finalUrl");
    const redirected = ownData(value, "redirected");
    if (!status.ok || !headers.ok || !body.ok || !finalUrl.ok || !redirected.ok) return null;
    const s = status.value;
    if (typeof s !== "number" || !Number.isInteger(s) || s < 100 || s > 599) return null;
    const b = body.value;
    if (b === null || typeof b !== "object" || Object.getPrototypeOf(b) !== Uint8Array.prototype) return null;
    const bytes = Uint8Array.prototype.slice.call(b as Uint8Array);
    const h = headers.value;
    if (!Array.isArray(h) || Object.getPrototypeOf(h) !== Array.prototype || h.length > HEADER_LIMITS.count) return null;
    const pairs: (readonly [string, string])[] = [];
    for (let i = 0; i < h.length; i++) {
      const e = ownData(h, String(i));
      if (!e.ok || !Array.isArray(e.value) || e.value.length !== 2) return null;
      const n = ownData(e.value, "0");
      const v = ownData(e.value, "1");
      if (!n.ok || !v.ok || typeof n.value !== "string" || typeof v.value !== "string") return null;
      if (n.value.length < 1 || n.value.length > HEADER_LIMITS.nameUnits || v.value.length > HEADER_LIMITS.valueUnits) return null;
      pairs.push([n.value, v.value]);
    }
    return { status: s, headers: pairs, body: bytes, finalUrl: finalUrl.value, redirected: redirected.value };
  } catch {
    return null;
  }
}

export function headerValues(headers: readonly (readonly [string, string])[], name: string): string[] {
  const out: string[] = [];
  for (const [n, v] of headers) if (n.toLowerCase() === name) out.push(v);
  return out;
}

export type GateResult =
  | { readonly kind: "body"; readonly value: unknown; readonly headers: readonly (readonly [string, string])[] }
  | { readonly kind: "not_found" }
  | { readonly kind: "cancelled" }
  | TransportOutcome;

const TRANSIENT_STATUS: readonly number[] = Object.freeze([500, 502, 503]);

function statusFailure(operation: ExplorerOperation, status: number): TransportFailure | "not_found" | null {
  if (status === 200) return null;
  if (status === 404) return operation === "detail" ? "not_found" : "list_unavailable";
  if (status === 400) return "upstream_rejected";
  if (status === 401 || status === 403) return "upstream_denied";
  if (status === 429) return "rate_limited";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 300 && status <= 399) return "redirect_denied";
  if (status >= 500) return "http_unavailable";
  return "unexpected_status";
}

// One dispatch, no retry, no fallback. Precedence: an elapsed deadline, then an aborted ctl, then the transport's own
// result. Gating order: transport reply shape, redirect and final URL, size, status, media type, strict UTF-8 and
// JSON. Error bodies are never read. On expiry ctl is aborted after the outcome is fixed.
export async function dispatch(
  send: (request: ExplorerHttpRequest, signal: AbortSignal) => unknown,
  operation: ExplorerOperation,
  network: Network,
  url: string,
  ctl: AbortController,
  deadline: Deadline,
): Promise<GateResult> {
  const s = await raceDeadline(
    deadline, (remainingMs) => send(buildRequest(operation, network, url, remainingMs), ctl.signal), () => ctl.abort(),
  );
  if (s.kind === "expired") return transportOutcome("deadline_exceeded");
  if (ctl.signal.aborted) return { kind: "cancelled" };
  if (s.kind === "rejected") return transportOutcome("transport_failed");
  const r = copyResponse(s.value);
  if (r === null) return transportOutcome("response_malformed");
  if ("failure" in r) {
    const f = FAILURE_MAP[r.failure];
    return f === "cancelled" ? { kind: "cancelled" } : transportOutcome(f);
  }
  if (r.redirected !== false) return transportOutcome(r.redirected === true ? "redirect_denied" : "response_malformed");
  if (r.finalUrl !== url) return transportOutcome("final_url_mismatch");
  if (r.body.byteLength > EXPLORER_MAX_RESPONSE_BYTES) return transportOutcome("response_too_large");
  const sf = statusFailure(operation, r.status);
  if (sf === "not_found") return { kind: "not_found" };
  if (sf === "http_unavailable") return transportOutcome(sf, TRANSIENT_STATUS.includes(r.status));
  if (sf !== null) return transportOutcome(sf);
  const types = headerValues(r.headers, "content-type");
  if (types.length !== 1 || !MEDIA_TYPE.test(types[0] as string)) return transportOutcome("media_type_invalid");
  const json = decodeTokenJson(r.body);
  if (!json.ok) return transportOutcome(json.failure);
  return { kind: "body", value: json.value, headers: r.headers };
}
