// The Hedera Mirror transport for one message observation at a time (05 rows 3-14, 53-59). Internal, and not reachable from
// the running server. It hands the published verifier a fetch that can do four exact GETs and nothing else, over the same
// HTTPS read as the Explorer transport: checked public addresses, bundled roots, no redirect, no retry, no reuse.
//
// Two kinds of failure are kept apart. What the Mirror or the way to it did goes back to the verifier, which names it with
// its own code. What this module refused is a fault: no source was asked, or not to the end, so no source code may stand
// for it, and the caller must drop whatever the verifier makes of it.
import { decodeStrictJson } from "@veraanchor/evidence-client";
import type { Network } from "@veraanchor/evidence-client";
import { withinBudget } from "./admission.ts";
import { LIMITS } from "./schemas.ts";
import { createHttpsGet, valuesOf } from "./transportNode.ts";
import type { Budget, HttpsReply, TransportDeps } from "./transportNode.ts";

// The verifier's own hosts for each network. There is no way to name another.
export const MIRROR_HOSTS: { readonly [N in Network]: string } = Object.freeze({
  testnet: "testnet.mirrornode.hedera.com", mainnet: "mainnet-public.mirrornode.hedera.com",
});

// Four GETs at most, each URL once: the message, a chunk window on either side of it, and the transaction.
export const MIRROR_LIMITS = Object.freeze({
  concurrentReads: 2,
  readTimeoutMs: LIMITS.readTimeoutMs,
  responseBytes: 1_048_576,
  // 3 MiB for a whole operation, less what its Explorer read may take (05:39).
  operationBytes: 3 * 1_048_576 - LIMITS.upstreamBytes,
});

// A checked locator. transactionId is the normalized form, or null when no transaction may be looked up.
export interface MirrorScope {
  readonly network: Network;
  readonly topicId: string;
  readonly sequenceNumber: number;
  readonly transactionId: string | null;
}

// deadline_exceeded: the time of the whole observation was over by the clock, whether or not a timer had said so yet.
export type MirrorFault = "egress_denied" | "operation_limit" | "rate_limited" | "deadline_exceeded";

export interface MirrorTransportDeps extends TransportDeps {
  // Asked right before each GET. False while the process holds reads back after a 429, from whichever source.
  readonly mayRead: () => boolean;
}

export interface MirrorSession {
  // For the verifier's fetch_impl.
  readonly read: (input: unknown, init?: RequestInit) => Promise<Response>;
  // The first refusal of this module, or null.
  readonly fault: () => MirrorFault | null;
  // Ends the session: live reads are stopped, and no other starts. Idempotent.
  readonly close: () => void;
}

const TIMESTAMP = /^[0-9]{1,12}\.[0-9]{1,9}$/;

function isPlainGet(init: RequestInit | undefined): boolean {
  return init?.method === "GET" && (init.body ?? null) === null && init.redirect === "error" && init.credentials === "omit"
    && JSON.stringify(init.headers) === '{"Accept":"application/json"}';
}

function isJson(headers: Extract<HttpsReply, { kind: "response" }>["headers"]): boolean {
  const types = valuesOf(headers, "content-type");
  return types.length === 1 && /^application\/json[ \t]*(?:;|$)/i.test(types[0] ?? "");
}

// ---- What the verifier cannot see, or does not compare ----
//
// It converts before it checks, and keeps one of several copies of a row. Three malformed replies would pass that way, so they
// are held back here and reach it as a body that is not usable. Everything else about a reply is left to it.

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const listOf = (v: unknown, name: string): unknown[] => { const list = isObject(v) ? v[name] : null; return Array.isArray(list) ? list : []; };

// The members it converts with Number(), or that JSON.parse converts for it. Both round: 40256.000000000001 becomes 40256.
const WHOLE = new Set(["sequence_number", "number", "total", "nonce", "seconds", "nanos"]);

// Whether a decimal number has no fraction, judged by its digits. Text of another form is for the verifier to refuse.
function isWhole(text: string): boolean {
  const m = /^[+-]?([0-9]*)(?:\.([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(text.trim());
  if (m === null) return true;
  const fraction = m[2] ?? "";
  const digits = `${m[1] ?? ""}${fraction}`;
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  return end === 0 || Number(m[3] ?? 0) - fraction.length + (digits.length - end) >= 0;
}

// The value of a strict JSON body, or null when it is not one or a member above has a fraction.
function readJson(body: Uint8Array): { readonly value: unknown } | null {
  if (!decodeStrictJson(body).ok) return null;
  let whole = true;
  const value: unknown = JSON.parse(new TextDecoder().decode(body), (name: string, v: unknown, context?: { readonly source?: string }) => {
    if (WHOLE.has(name) && (typeof v === "number" || typeof v === "string")) {
      const text = typeof v === "string" ? v : context?.source;
      if (text === undefined || !isWhole(text)) whole = false;
    }
    return v;
  });
  return whole ? { value } : null;
}

// It turns an identifier into text first, and a list of one string becomes that string.
const hasTextId = (row: unknown): boolean => !isObject(row) || row.transaction_id === undefined || row.transaction_id === null || typeof row.transaction_id === "string";

// The members that make up a chunk group's identifier. Naming them fixes their order and leaves out any other.
const GROUP = [
  "transaction_id", "transactionId", "transactionID", "account_id", "accountId", "transaction_valid_start", "transactionValidStart", "valid_start_timestamp",
  "seconds", "nanos", "nonce", "scheduled",
];
const numberOf = (v: unknown): number | null => (typeof v === "number" || typeof v === "string" ? Number(v) : null);

// Of two copies of one message it compares the bytes and the chunk number, and keeps the later one. Were they to differ in the
// group or its total, the order of the rows would decide whether there is a digest. Remembers every row it is shown.
function createCopyCheck(): (row: unknown) => boolean {
  const seen = new Map<string, string>();
  return (row) => {
    // Without these the row is malformed, which the verifier reports.
    if (!isObject(row) || typeof row.topic_id !== "string") return true;
    const info = row.chunk_info;
    const message = `${numberOf(row.sequence_number)}@${row.topic_id}`;
    const chunk = isObject(info) ? JSON.stringify([numberOf(info.total), info.initial_transaction_id ?? info.initialTransactionId], GROUP) : "";
    const known = seen.get(message);
    seen.set(message, chunk);
    return known === undefined || known === chunk;
  };
}

// The message's own timestamp, as the Mirror wrote it. The verifier derives its chunk windows from it.
function timestampOf(row: unknown): string | null {
  const t = isObject(row) ? row.consensus_timestamp : null;
  return typeof t === "string" && TIMESTAMP.test(t) ? t : null;
}

export function createMirrorTransport(deps: MirrorTransportDeps): { open(scope: MirrorScope, signal: AbortSignal, within: Budget): MirrorSession } {
  const get = createHttpsGet(deps);

  // `within` is the time of the whole observation, as its caller measures it.
  function open(scope: MirrorScope, signal: AbortSignal, within: Budget): MirrorSession {
    const host = MIRROR_HOSTS[scope.network];
    const origin = `https://${host}`;
    const messages = `${origin}/api/v1/topics/${scope.topicId}/messages`;
    const message = `${messages}/${scope.sequenceNumber}`;
    const transaction = scope.transactionId === null ? null : `${origin}/api/v1/transactions/${scope.transactionId.replace(/@([0-9]+)\./, "-$1-")}`;
    // What may still be asked. An URL leaves the set when it is asked, and the others enter it with the message.
    const allowed = new Set([message]);
    let active = 0;
    let bytes = 0;
    let ended = false;
    let fault: MirrorFault | null = null;

    // Stops every live read of this session at once, whoever ends it.
    const stop = new AbortController();
    const close = (): void => {
      ended = true;
      signal.removeEventListener("abort", close);
      stop.abort("call_ended");
    };
    if (signal.aborted) close();
    else signal.addEventListener("abort", close, { once: true });

    const refuse = (why: MirrorFault): Error => {
      fault ??= why;
      close();
      return new Error("mirror_read_refused");
    };
    const mayRead = (): boolean => { try { return deps.mayRead() === true; } catch { return false; } };
    // By the clock and not by a timer, which a busy process delivers late. A clock that cannot be read leaves no time.
    const isOver = (): boolean => { try { return !withinBudget(deps.scheduler.now(), within.startedAt, within.budgetMs); } catch { return true; } };
    // One for the message and both windows: any two of them can hold the same row.
    const agrees = createCopyCheck();
    const isSound = (input: string, value: unknown): boolean => {
      if (input === message) return agrees(value);
      return input === transaction ? listOf(value, "transactions").every(hasTextId) : listOf(value, "messages").every(agrees);
    };
    const take = (n: number): boolean => {
      bytes += n;
      if (bytes <= MIRROR_LIMITS.operationBytes) return true;
      refuse("operation_limit");
      return false;
    };

    async function read(input: unknown, init?: RequestInit): Promise<Response> {
      if (ended) throw new Error("mirror_read_ended");
      if (typeof input !== "string" || !allowed.has(input) || !isPlainGet(init) || active >= MIRROR_LIMITS.concurrentReads) throw refuse("egress_denied");
      if (isOver()) throw refuse("deadline_exceeded");
      if (!mayRead()) throw refuse("rate_limited");
      allowed.delete(input);
      active++;
      const r = await get({
        host, path: input.slice(origin.length), maxResponseBytes: MIRROR_LIMITS.responseBytes, timeoutMs: MIRROR_LIMITS.readTimeoutMs,
        // No Age rule: a consensus message does not change, and one not yet known is reported as not found.
        accepts: () => true, take, within,
      }, stop.signal);
      active--;
      // A read that this ended is not the Mirror's failure, and a reply that came too late is not its word.
      if (isOver()) throw refuse("deadline_exceeded");
      if (r.kind === "response" && r.status === 200) {
        const json = isJson(r.headers) ? readJson(r.body) : null;
        if (json !== null && isSound(input, json.value)) {
          if (input === message) {
            const at = timestampOf(json.value);
            if (at !== null) for (const [order, bound] of [["desc", "lte"], ["asc", "gte"]]) allowed.add(`${messages}?order=${order}&limit=100&timestamp=${bound}%3A${at}`);
            if (transaction !== null) allowed.add(transaction);
          }
          return new Response(r.body);
        }
      }
      // Nothing after this can lead to an observation, so nothing more is sent. A sibling that is still being read is stopped
      // when the caller closes the session: stopped here, it could be named as the cause.
      ended = true;
      if (r.kind === "response") {
        // The status alone, or for a body that is not sound, strict JSON in the right media type, no body: the verifier judges that.
        return r.status === 200 ? new Response("") : new Response(null, { status: r.status });
      }
      // Over the limit: the least size it can have, in the header the verifier reads.
      if (r.kind === "failure" && r.failure === "too_large") return new Response(null, { headers: { "content-length": String(MIRROR_LIMITS.responseBytes + 1) } });
      throw new Error("mirror_read_failed");
    }

    return Object.freeze({ read, fault: () => fault, close });
  }
  return Object.freeze({ open });
}
