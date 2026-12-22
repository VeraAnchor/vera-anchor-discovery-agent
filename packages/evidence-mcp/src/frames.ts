// Frame guards (R:83-89). Pure functions over bytes and values: no stream, pipe, process or SDK access. A later
// adapter feeds chunks in and writes the returned text out. Byte counts are UTF-8 and exclude the single LF delimiter;
// a CR before the LF is counted. Both maxima are inclusive.
import type { ToolResult } from "./project.ts";
import { tooLargeResult } from "./project.ts";
import { deepFreeze, LIMITS, utf8Bytes } from "./schemas.ts";

// ---- Fixed RPC errors ----

// Fixed ASCII messages, each within LIMITS.errorMessageBytes. Nothing generated elsewhere reaches a peer.
export const RPC_ERRORS = deepFreeze({
  "-32700": "Parse error",
  "-32600": "Invalid request",
  "-32601": "Method not found",
  "-32602": "Invalid params",
  "-32603": "Internal error",
  "-32022": "Unsupported protocol version",
} as const);
export type RpcErrorCode = -32700 | -32600 | -32601 | -32602 | -32603 | -32022;
export type RequestId = string | number;

const VERSION = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const VERSIONS_MAX = 16;

export interface RpcError {
  readonly code: RpcErrorCode;
  readonly message: string;
  readonly data?: { readonly supported: readonly string[] };
}

// The only error object that may be sent. An unknown code becomes -32603. Data is dropped, except the list of
// supported protocol revisions on -32022, and only entries shaped like a revision date.
export function rpcError(code: unknown, supported?: readonly unknown[]): RpcError {
  const known = typeof code === "number" && Object.hasOwn(RPC_ERRORS, String(code));
  const c = (known ? code : -32603) as RpcErrorCode;
  const message = RPC_ERRORS[String(c) as keyof typeof RPC_ERRORS];
  if (c !== -32022 || !Array.isArray(supported)) return deepFreeze({ code: c, message });
  const list = supported.slice(0, VERSIONS_MAX).filter((v): v is string => typeof v === "string" && VERSION.test(v));
  return deepFreeze({ code: c, message, data: { supported: list } });
}

export function rpcErrorMessage(id: RequestId | null, code: unknown, supported?: readonly unknown[]): object {
  return deepFreeze({ jsonrpc: "2.0", id, error: rpcError(code, supported) });
}

// ---- Number exactness ----

const NUMBER = /^(-?)([0-9]+)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/;

// Sign, significant digits and decimal exponent of a decimal literal, or null.
function decimal(text: string): string | null {
  const m = NUMBER.exec(text);
  if (m === null) return null;
  const fraction = m[3] ?? "";
  let digits = ((m[2] ?? "") + fraction).replace(/^0+/, "");
  let exponent = Number(m[4] ?? "0") - fraction.length;
  const trimmed = digits.replace(/0+$/, "");
  exponent += digits.length - trimmed.length;
  digits = trimmed;
  return digits === "" ? "0" : `${m[1] ?? ""}${digits}e${String(exponent)}`;
}

// True when the JSON number token denotes exactly the value it was converted to. 1.0 is exact; a fraction or a large
// integer that conversion rounded is not.
export function isExactNumberToken(source: string, value: number): boolean {
  const a = decimal(source);
  return a !== null && Number.isFinite(value) && a === decimal(String(value));
}

// ---- Inbound guard ----

export interface InboundDeps {
  // The client's strict scan: RFC 8259 grammar, depth <= 64, no duplicate member name at any depth.
  readonly isStrictJsonText: (text: string) => boolean;
}

export type InboundEvent =
  // One JSON object. `id` is undefined for a notification. `cancels` is the typed target of a notifications/cancelled
  // notification and undefined for every other message: an adapter matches cancellation on it and on nothing else.
  // `limitInexact` is true when params.arguments.limit was a number token that conversion changed.
  | {
    readonly kind: "message"; readonly message: object; readonly id: RequestId | undefined;
    readonly cancels: RequestId | undefined; readonly limitInexact: boolean;
  }
  // Always answered with a null ID. -32700: encoding, BOM, grammar, depth or duplicate key. -32600: oversize line,
  // non-object, batch or unusable ID. No dispatch for either.
  | { readonly kind: "reject"; readonly code: -32700 | -32600 };

export interface InboundGuard {
  // Events for every complete line in the chunk, in order. Empty lines produce none, and neither does a cancellation
  // notification whose target is not an exact request ID: it reaches nothing and is never delivered.
  push(chunk: Uint8Array): InboundEvent[];
  // Bytes held for the unfinished line: never more than LIMITS.inboundBytes.
  buffered(): number;
  // Discards the unfinished line (end of input or shutdown).
  reset(): void;
}

const PARSE_ERROR: InboundEvent = Object.freeze({ kind: "reject", code: -32700 });
const INVALID_REQUEST: InboundEvent = Object.freeze({ kind: "reject", code: -32600 });

function ownValue(o: object, key: string): { present: boolean; value: unknown } {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d !== undefined && "value" in d ? { present: true, value: d.value } : { present: false, value: undefined };
}
const isObject = (v: unknown): v is object => v !== null && typeof v === "object" && !Array.isArray(v);

const CANCELLED_METHOD = "notifications/cancelled";

// The event for one line, or null for a line that is dropped in silence.
function decodeLine(bytes: Uint8Array, deps: InboundDeps): InboundEvent | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return PARSE_ERROR;
  let text: string;
  let root: unknown;
  // Holder and member name of every number whose token was not exact.
  const inexact = new Map<object, Set<string>>();
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (deps.isStrictJsonText(text) !== true) return PARSE_ERROR;
    const reviver = function (this: unknown, key: string, value: unknown, context?: { source?: unknown }): unknown {
      if (typeof value === "number" && isObject(this)) {
        const source = context?.source;
        // Without source text the token cannot be shown exact, so it is not.
        if (typeof source !== "string" || !isExactNumberToken(source, value)) {
          const names = inexact.get(this) ?? new Set<string>();
          names.add(key);
          inexact.set(this, names);
        }
      }
      return value;
    };
    root = JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown);
  } catch {
    return PARSE_ERROR;
  }
  if (!isObject(root)) return INVALID_REQUEST;
  // A request ID in any position: a string, or a safe integer whose token denoted exactly that integer. Decided
  // here, while the token is still known; after conversion a rounded number cannot be told from an exact one.
  const isExactId = (holder: object, name: string, v: unknown): v is RequestId => (
    typeof v === "string" || (typeof v === "number" && Number.isSafeInteger(v) && inexact.get(holder)?.has(name) !== true)
  );
  const id = ownValue(root, "id");
  if (id.present && !isExactId(root, "id", id.value)) return INVALID_REQUEST;
  const params = ownValue(root, "params").value;
  // A cancellation names another request, so its target is held to the same rule as an ID (R:86). A notification
  // that fails it is dropped without a reply or an event; the request form is refused like any unusable ID.
  let cancels: RequestId | undefined;
  if (ownValue(root, "method").value === CANCELLED_METHOD) {
    const target = isObject(params) ? ownValue(params, "requestId").value : undefined;
    if (!isObject(params) || !isExactId(params, "requestId", target)) return id.present ? INVALID_REQUEST : null;
    if (!id.present) cancels = target;
  }
  const args = isObject(params) ? ownValue(params, "arguments").value : undefined;
  const limitInexact = isObject(args) && inexact.get(args)?.has("limit") === true;
  return { kind: "message", message: root, id: id.present ? (id.value as RequestId) : undefined, cancels, limitInexact };
}

// Splits bytes into LF-terminated lines without ever holding more than LIMITS.inboundBytes of one line. An oversize
// line is dropped through its LF with one -32600, then the guard is in step again.
export function createInboundGuard(deps: InboundDeps): InboundGuard {
  const line = new Uint8Array(LIMITS.inboundBytes);
  let length = 0;
  let discarding = false;

  function push(chunk: Uint8Array): InboundEvent[] {
    const events: InboundEvent[] = [];
    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i] as number;
      if (b === 0x0a) {
        if (discarding) discarding = false;
        else if (length > 0) {
          const event = decodeLine(line.slice(0, length), deps);
          if (event !== null) events.push(event);
        }
        length = 0;
      } else if (!discarding) {
        if (length === LIMITS.inboundBytes) {
          events.push(INVALID_REQUEST);
          discarding = true;
          length = 0;
        } else {
          line[length++] = b;
        }
      }
    }
    return events;
  }

  return Object.freeze({
    push,
    buffered: () => length,
    reset: () => { length = 0; discarding = false; },
  });
}

// ---- In-flight request IDs ----

// Bound on tracked IDs. Internal policy, not a wire limit: a full table refuses the new request.
export const IN_FLIGHT_MAX = 256;

export interface InFlight {
  // False for an ID already in flight (the original is untouched) or when the table is full: answer -32600, null ID.
  begin(id: RequestId): boolean;
  end(id: RequestId): void;
  has(id: RequestId): boolean;
  size(): number;
}

// String "1" and number 1 are different IDs.
const idKey = (id: RequestId): string => (typeof id === "string" ? `s${id}` : `n${String(id)}`);

export function createInFlight(): InFlight {
  const live = new Set<string>();
  return Object.freeze({
    begin(id: RequestId): boolean {
      const key = idKey(id);
      if (live.has(key) || live.size >= IN_FLIGHT_MAX) return false;
      live.add(key);
      return true;
    },
    end: (id: RequestId): void => { live.delete(idKey(id)); },
    has: (id: RequestId): boolean => live.has(idKey(id)),
    size: (): number => live.size,
  });
}

// ---- Outbound guard ----

export type Encoded =
  | { readonly ok: true; readonly text: string; readonly bytes: number }
  | { readonly ok: false; readonly reason: "too_large" | "unserializable" };

// One complete frame without its LF, or a refusal. Never a partial or truncated frame.
export function encodeOutbound(message: unknown): Encoded {
  let text: string | undefined;
  try { text = JSON.stringify(message); } catch { return { ok: false, reason: "unserializable" }; }
  if (typeof text !== "string") return { ok: false, reason: "unserializable" };
  const bytes = utf8Bytes(text);
  return bytes > LIMITS.outboundBytes ? { ok: false, reason: "too_large" } : { ok: true, text, bytes };
}

export type FittedResponse =
  | { readonly kind: "frame"; readonly text: string; readonly bytes: number; readonly result: ToolResult; readonly replaced: boolean }
  // Even the replacement does not fit: send the fixed -32603 instead, and nothing of the result.
  | { readonly kind: "fail" };

// Measures the final message, as `wrap` builds it around the result (ID, revision metadata, both representations).
// Over the bound, the tool result is replaced once by server/response_too_large and measured again (R:87).
export function fitToolResponse(wrap: (result: ToolResult) => unknown, result: ToolResult): FittedResponse {
  const first = encodeOutbound(wrap(result));
  if (first.ok) return { kind: "frame", text: first.text, bytes: first.bytes, result, replaced: false };
  if (first.reason !== "too_large") return { kind: "fail" };
  const replacement = tooLargeResult(result);
  if (replacement === null) return { kind: "fail" };
  const second = encodeOutbound(wrap(replacement));
  return second.ok ? { kind: "frame", text: second.text, bytes: second.bytes, result: replacement, replaced: true } : { kind: "fail" };
}
