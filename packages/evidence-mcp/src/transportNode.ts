// The production Explorer transport: one bounded HTTPS GET to the fixed Explorer origin per request (05 rows 3-13, 53, 58,
// 59). Internal. Node's DNS, TLS and HTTP come in through NodeHttp, which cli.ts fills in, so this module names no host API.
// The client keeps its own gates on status, media type, encoding, JSON and network, and its ten-second deadline.
// createHttpsGet is the read itself. mirrorTransport.ts, which nothing in the server uses yet, shares it.
//
// Outcomes: a response, one of the client's closed failure names, or a rejection with a fixed error. The client reports a
// rejection as `transport_failed`; it stands for a reply that breaks this transport's own rules and has no name there.
import {
  datasetKeyError, detailUrl, EXPLORER_API_ORIGIN, EXPLORER_MAX_RESPONSE_BYTES, EXPLORER_TIMEOUT_MS, parseSearchInput, searchUrl,
} from "@veraanchor/evidence-client";
import type { ExplorerHttpRequest, ExplorerHttpResponse, ExplorerHttpTransport, ExplorerHttpTransportFailure } from "@veraanchor/evidence-client";
import { isPublicIPv4, isPublicIPv6 } from "./address.ts";
import { withinBudget } from "./admission.ts";
import type { Scheduler } from "./admission.ts";
import { LIMITS, SERVER_NAME } from "./schemas.ts";

// ---- The host surface, as structural types that Node's own objects satisfy ----

export interface Resolver {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
  cancel(): void;
}
interface Emitter { on(event: string, listener: (value?: unknown) => void): unknown }
export interface ClientRequest extends Emitter {
  maxHeadersCount: number | null;
  end(): unknown;
  destroy(): unknown;
}
export interface IncomingResponse extends Emitter {
  readonly statusCode?: number | undefined;
  readonly rawHeaders: string[];
  readonly complete: boolean;
}
export interface Agent { destroy(): void }

type LookupCallback = (error: Error | null, address: string | { address: string; family: number }[], family?: number) => void;

export interface RequestOptions {
  readonly protocol: "https:";
  readonly host: string;
  readonly port: 443;
  readonly method: "GET";
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly agent: Agent;
  readonly lookup: (hostname: string, options: { all?: boolean | undefined }, callback: LookupCallback) => void;
  readonly autoSelectFamily: false;
  readonly servername: string;
  readonly ca: string[];
  readonly rejectUnauthorized: true;
  readonly minVersion: "TLSv1.2";
  readonly maxHeaderSize: number;
  readonly insecureHTTPParser: false;
}

export interface NodeHttp {
  // A new resolver, so that cancelling one request's lookups touches no other request.
  resolver(): Resolver;
  agent(options: { readonly keepAlive: false; readonly maxCachedSessions: 0 }): Agent;
  request(options: RequestOptions, onResponse: (response: IncomingResponse) => void): ClientRequest;
  // The roots bundled with Node, never the system's or the environment's.
  rootCertificates(): readonly string[];
}

export interface TransportDeps {
  readonly net: NodeHttp;
  readonly scheduler: Scheduler;
  // How long a 429 holds back later reads, in milliseconds: the default pause, or a longer valid Retry-After. Called for
  // every 429 as it arrives, whatever becomes of the reply itself.
  readonly onRetryAfter: (ms: number) => void;
}

// ---- Fixed policy ----

const HOST = new URL(EXPLORER_API_ORIGIN).hostname;
const headersFor = (host: string): Record<string, string> => ({
  "Host": host, "Accept": "application/json", "Accept-Encoding": "identity", "Cache-Control": "no-cache", "User-Agent": SERVER_NAME,
});
const MAX_HEADER_BYTES = 16_384;
// How long one checked address may take to accept before the next is tried instead, inside the request's own limit.
const ADDRESS_ATTEMPT_MS = 1000;
// Oldest shared copy accepted, in seconds, even when the reply itself allows more (03:58, R:103).
const MAX_AGE_SECONDS = Object.freeze({ search: 30, detail: 60 });
// A connection that broke during the TLS handshake, as opposed to a peer that failed its checks.
const CONNECTION_CODES: readonly string[] = ["ECONNRESET", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN"];

const codeOf = (error: unknown): unknown => (error !== null && typeof error === "object" && "code" in error ? error.code : undefined);

// The request's path when the request is one of the two public reads, exactly as the client builds them. Null otherwise.
function admittedPath(request: ExplorerHttpRequest): string | null {
  try {
    const { operation, method, url, accept, network, maxResponseBytes, timeoutMs } = request;
    if (method !== "GET" || accept !== "application/json" || (network !== "testnet" && network !== "mainnet")) return null;
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > EXPLORER_MAX_RESPONSE_BYTES) return null;
    if (typeof timeoutMs !== "number" || !(timeoutMs > 0 && timeoutMs <= EXPLORER_TIMEOUT_MS)) return null;
    // The parser must leave the text as it is: no dot segments, credentials, port, fragment or other normalization.
    const u = new URL(url);
    if (u.href !== url || u.origin !== EXPLORER_API_ORIGIN) return null;
    let rebuilt: string;
    if (operation === "search") {
      const input = parseSearchInput({ type: "dataset", network, q: u.searchParams.get("q"), limit: Number(u.searchParams.get("limit")) });
      if (!input.ok) return null;
      rebuilt = searchUrl(network, input.value.q, input.value.limit);
    } else if (operation === "detail") {
      const key = decodeURIComponent(u.pathname.slice(u.pathname.lastIndexOf("/") + 1));
      // Reserved keys name other routes under the same path.
      if (datasetKeyError(key) !== null) return null;
      rebuilt = detailUrl(network, key);
    } else return null;
    return rebuilt === url ? url.slice(EXPLORER_API_ORIGIN.length) : null;
  } catch {
    return null;
  }
}

interface Address { readonly address: string; readonly family: 4 | 6 }

// Every A and AAAA record, or a failure. One address that is not public refuses the whole answer.
// `over` is asked right before each of the two lookups: making the resolver, or starting the first lookup, may have taken
// the time that was left. A lookup it refuses is not started.
async function resolvePublic(resolver: Resolver, host: string, over: () => boolean): Promise<Address[] | "address_denied" | "connection_failed"> {
  const records = async (read: () => Promise<string[]>): Promise<string[]> => {
    try {
      if (over()) throw new Error();
      return await read();
    } catch (error) {
      // No records of this kind is an answer. Any other failure leaves the set unknown.
      if (["ENODATA", "ENOTFOUND"].includes(String(codeOf(error)))) return [];
      throw error;
    }
  };
  try {
    const [v4, v6] = await Promise.all([records(() => resolver.resolve4(host)), records(() => resolver.resolve6(host))]);
    if (!v4.every(isPublicIPv4) || !v6.every(isPublicIPv6)) return "address_denied";
    const all = [...v4.map((address) => ({ address, family: 4 as const })), ...v6.map((address) => ({ address, family: 6 as const }))];
    return all.length === 0 ? "connection_failed" : all;
  } catch {
    return "connection_failed";
  }
}

// The order in which the addresses are tried, which is Node's own: each once, IPv4 and IPv6 in turn, so that a family
// without a working route does not take all the time.
function inTurn(found: readonly Address[]): Address[] {
  const of = (family: 4 | 6): Address[] => [...new Map(found.filter((a) => a.family === family).map((a) => [a.address, a])).values()];
  const [v4, v6] = [of(4), of(6)];
  return found.flatMap((_, i) => [v4[i], v6[i]]).filter((a) => a !== undefined);
}

export type Pairs = readonly (readonly [string, string])[];
const pairsOf = (raw: readonly string[]): [string, string][] => {
  const pairs: [string, string][] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([raw[i] ?? "", raw[i + 1] ?? ""]);
  return pairs;
};
// Without the optional whitespace HTTP allows around a value: space and tab only. trim() would also remove characters
// that make a value malformed, such as 0xa0.
const withoutOws = (text: string): string => {
  const blank = (i: number): boolean => text[i] === " " || text[i] === "\t";
  let [from, to] = [0, text.length];
  while (from < to && blank(from)) from++;
  while (to > from && blank(to - 1)) to--;
  return text.slice(from, to);
};
export const valuesOf = (headers: Pairs, name: string): string[] => headers.filter(([n]) => n.toLowerCase() === name).map(([, v]) => withoutOws(v));
// Decimal digits and nothing else, leading zeros included, with an exact value.
const wholeSeconds = (text: string | undefined): number | null => {
  const seconds = text !== undefined && /^[0-9]+$/.test(text) ? Number(text) : Number.NaN;
  return Number.isSafeInteger(seconds) ? seconds : null;
};

function isIdentity(headers: Pairs): boolean {
  return valuesOf(headers, "content-encoding").every((v) => v.toLowerCase() === "identity");
}

// False for a shared copy that is too old, or whose age cannot be read. No Age header means no shared copy.
function isFresh(headers: Pairs, operation: "search" | "detail"): boolean {
  const ages = valuesOf(headers, "age");
  if (ages.length === 0) return true;
  const age = ages.length === 1 ? wholeSeconds(ages[0]) : null;
  let limit: number = MAX_AGE_SECONDS[operation];
  for (const directive of valuesOf(headers, "cache-control").join(",").split(",")) {
    const [name, value] = directive.split("=", 2);
    // A max-age that cannot be read allows nothing.
    if (name?.trim().toLowerCase() === "max-age") limit = Math.min(limit, wholeSeconds(withoutOws(value ?? "").replace(/^"(.*)"$/, "$1")) ?? 0);
  }
  return age !== null && age < limit;
}

// The pause a 429 asks for. Retry-After counts as whole seconds only and can only lengthen the default: a date, a sign, a
// fraction, a repeated header or none at all means the default.
function pauseMs(headers: Pairs): number {
  const values = valuesOf(headers, "retry-after");
  const ms = values.length === 1 ? (wholeSeconds(values[0]) ?? 0) * 1000 : 0;
  return Number.isSafeInteger(ms) ? Math.max(ms, LIMITS.defaultCooldownMs) : LIMITS.defaultCooldownMs;
}

// ---- One request ----

// What one read may do. The caller has already decided that this host and path are allowed.
export interface HttpsRead {
  readonly host: string;
  readonly path: string;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
  // Asked once, for a 200 with no content coding, before its body is read. False refuses the reply.
  readonly accepts: (headers: Pairs) => boolean;
  // Asked for every piece of the body, with its size, after the limit above. False ends the read as too_large.
  readonly take?: (bytes: number) => boolean;
  // The time of the whole operation this read is part of, on the same clock. Whichever limit comes first ends the read.
  readonly within?: Budget;
}
export interface Budget { readonly startedAt: number; readonly budgetMs: number }
export type HttpsReply =
  // Any status. The body is empty unless the status is 200.
  | { readonly kind: "response"; readonly status: number; readonly headers: Pairs; readonly body: Uint8Array<ArrayBuffer> }
  | { readonly kind: "failure"; readonly failure: "cancelled" | "timeout" | "too_large" | "address_denied" | "tls_failed" | "connection_failed" }
  // The reply broke this module's own rules, or the host faulted. Nothing of either is kept.
  | { readonly kind: "refused" };

// One bounded GET, shared by the Explorer and the Mirror transport. The returned promise never rejects.
export function createHttpsGet({ net, scheduler, onRetryAfter }: TransportDeps): (read: HttpsRead, signal: AbortSignal) => Promise<HttpsReply> {
  type Failure = Extract<HttpsReply, { kind: "failure" }>["failure"];
  const failure = (name: Failure): HttpsReply => ({ kind: "failure", failure: name });

  return ({ host, path, maxResponseBytes, timeoutMs, accepts, take, within }, signal) => {
    if (signal.aborted) return Promise.resolve(failure("cancelled"));

    return new Promise((resolve) => {
      // Everything this request holds, released together the moment its outcome is known: the abort listener, the timer,
      // pending lookups, the socket and its agent. Whatever the host still reports afterwards finds it settled.
      let settled = false;
      // Elapsed time decides, not the order in which the host gets round to its callbacks: whatever is handled at or after
      // the limit is a timeout, even with the timer still queued. A clock that cannot be read leaves no time.
      const clock = (): number => { try { return scheduler.now(); } catch { return Number.NaN; } };
      const limits: Budget[] = [{ startedAt: clock(), budgetMs: timeoutMs }, ...(within === undefined ? [] : [within])];
      const expired = (): boolean => { const now = clock(); return !limits.every((b) => withinBudget(now, b.startedAt, b.budgetMs)); };
      const held: (() => void)[] = [];
      const settle = (finish: () => void): void => {
        if (settled) return;
        settled = true;
        finish();
        for (const release of held.splice(0).reverse()) {
          try { release(); } catch { /* the outcome stands */ }
        }
      };
      const hold = (release: () => void): void => { if (settled) release(); else held.push(release); };
      // Every outcome but a cancellation, which counts at any time, passes the time check here.
      const finish = (outcome: () => void): void => { settle(() => { if (expired()) resolve(failure("timeout")); else outcome(); }); };
      const done = (value: HttpsReply): void => { finish(() => { resolve(value); }); };
      const fail = (name: Failure): void => { done(failure(name)); };
      const refuse = (): void => { done({ kind: "refused" }); };
      // Host callbacks run on no caller's stack: an exception there would end the process. None does any work once the
      // time is over.
      const guarded = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A): void => {
        if (settled) return;
        if (expired()) { fail("timeout"); return; }
        try { fn(...args); } catch { refuse(); }
      };

      function receive(response: IncomingResponse): void {
        const status = response.statusCode ?? 0;
        const headers = pairsOf(response.rawHeaders);
        const respond = (body: Uint8Array<ArrayBuffer>): void => { done({ kind: "response", status, headers, body }); };
        if (status !== 200) {
          // A redirect is never followed and an error body is never read: the caller decides from the status.
          respond(new Uint8Array(0));
          return;
        }
        if (!isIdentity(headers) || !accepts(headers)) { refuse(); return; }
        if (valuesOf(headers, "content-length").some((v) => Number(v) > maxResponseBytes)) { fail("too_large"); return; }
        const chunks: Uint8Array[] = [];
        let size = 0;
        response.on("data", guarded((chunk) => {
          if (!(chunk instanceof Uint8Array)) throw new TypeError();
          size += chunk.byteLength;
          if (size > maxResponseBytes || take?.(chunk.byteLength) === false) { chunks.length = 0; fail("too_large"); return; }
          chunks.push(chunk);
        }));
        response.on("end", guarded(() => {
          if (!response.complete) { fail("connection_failed"); return; }
          // A plain Uint8Array: the client refuses a Buffer.
          const body = new Uint8Array(size);
          let at = 0;
          for (const chunk of chunks) { body.set(chunk, at); at += chunk.byteLength; }
          respond(body);
        }));
        response.on("close", () => { fail("connection_failed"); });
      }

      // Tries the first address, and the others after it for as long as none accepts and time is left. Node can go through a
      // list by itself, but when an attempt fails while it is being started, Node starts the next in the same turn and
      // nothing can stop it. So each address has a request of its own, one at a time. A request is written only once its
      // connection is made, and from then on no other address is tried: the host gets one GET at most.
      function connect(addresses: readonly Address[]): void {
        const { address, family } = addresses[0] as Address;
        const others = addresses.slice(1);
        // What this attempt holds, released when the next address takes over or the outcome is known.
        const parts: (() => void)[] = [];
        const drop = (): void => { for (const release of parts.splice(0).reverse()) { try { release(); } catch { /* given up all the same */ } } };
        hold(drop);
        const own = (release: () => void): void => { if (settled) release(); else parts.push(release); };
        // Set when the next address has taken over: whatever Node still reports about this one is ignored.
        let over = false;
        const mine = <A extends unknown[]>(fn: (...args: A) => void) => guarded((...args: A): void => { if (!over) fn(...args); });
        let phase: "connect" | "handshake" | "http" = "connect";
        let answered = false;
        const lost = (): void => {
          if (phase !== "connect" || others.length === 0) { fail("connection_failed"); return; }
          over = true;
          drop();
          connect(others);
        };
        // One agent for one connection: nothing is kept alive, resumed or shared, and no proxy setting reaches it.
        const agent = net.agent({ keepAlive: false, maxCachedSessions: 0 });
        own(() => { agent.destroy(); });
        const pause = (ms: number): void => { try { onRetryAfter(ms); } catch { /* the reply is judged all the same */ } };
        const options: RequestOptions = {
          protocol: "https:", host, port: 443, method: "GET", path, headers: headersFor(host), agent,
          // The checked address is the only one this connection can use: the name is not looked up again.
          // Node asks inside request() and connects as soon as it has the answer. It is given once request() has returned:
          // a connection that fails at once, as without a route, would otherwise make request() throw and leave a socket
          // whose error nobody can listen to, which ends the process. Its time check is the last one before the connection.
          lookup: (_hostname, wanted, callback) => {
            void Promise.resolve().then(mine(() => {
              if (wanted.all === true) callback(null, [{ address, family }]);
              else callback(null, address, family);
            }));
          },
          autoSelectFamily: false,
          servername: host, ca: [...net.rootCertificates()], rejectUnauthorized: true, minVersion: "TLSv1.2",
          maxHeaderSize: MAX_HEADER_BYTES, insecureHTTPParser: false,
        };
        if (expired()) { fail("timeout"); return; }
        const outgoing = net.request(options, (response) => {
          answered = true;
          // Also keeps a late stream error from becoming an unhandled one.
          response.on("error", () => { fail("connection_failed"); });
          // Ahead of every other rule, the time limit included: the host has said it, whatever is wrong with the reply.
          if (response.statusCode === 429) pause(pauseMs(pairsOf(response.rawHeaders)));
          mine(receive)(response);
        });
        own(() => { outgoing.destroy(); });
        // No silent cut of the header list. Its size is limited above.
        outgoing.maxHeadersCount = 0;
        outgoing.on("socket", mine((socket) => {
          const s = socket as Emitter;
          s.on("connect", mine(() => { phase = "handshake"; }));
          s.on("secureConnect", mine(() => { phase = "http"; }));
        }));
        const broken = mine((error: unknown) => {
          const code = String(codeOf(error));
          if (phase === "handshake" && !CONNECTION_CODES.includes(code)) fail("tls_failed");
          else if (code === "HPE_HEADER_OVERFLOW") fail("too_large");
          else if (code.startsWith("HPE_")) refuse();
          else lost();
        });
        // Stays attached after the end, for errors that destroying the request brings up.
        outgoing.on("error", (error) => {
          // The parser drops a reply whose header block is over the limit and never tells its status: it may be a 429.
          if (!answered && codeOf(error) === "HPE_HEADER_OVERFLOW") pause(LIMITS.defaultCooldownMs);
          broken(error);
        });
        outgoing.on("close", mine(lost));
        outgoing.end();
        if (others.length === 0) return;
        const timer = scheduler.set(mine(() => { if (phase === "connect") lost(); }), ADDRESS_ATTEMPT_MS);
        own(() => { scheduler.clear(timer); });
      }

      guarded(() => {
        const onAbort = (): void => { settle(() => { resolve(failure("cancelled")); }); };
        signal.addEventListener("abort", onAbort, { once: true });
        hold(() => { signal.removeEventListener("abort", onAbort); });
        // The timer only wakes the time check. A host may deliver it early: it is then set again for what is left.
        let timer: unknown;
        const arm: () => void = guarded(() => {
          const now = clock();
          const left = Math.min(...limits.map((b) => b.budgetMs - (now - b.startedAt)));
          if (left > 0) timer = scheduler.set(arm, Math.ceil(left));
          else fail("timeout");
        });
        arm();
        if (settled) return;
        hold(() => { scheduler.clear(timer); });
        if (expired()) { fail("timeout"); return; }
        const resolver = net.resolver();
        hold(() => { resolver.cancel(); });
        // No lookup once the outcome is known or the time is over, which ends the read and cancels a lookup already begun.
        const over = (): boolean => { if (!settled && expired()) fail("timeout"); return settled; };
        resolvePublic(resolver, host, over).then(guarded((found) => {
          if (typeof found === "string") fail(found);
          else connect(inTurn(found));
        }), refuse);
      })();
    });
  };
}

// ---- Explorer ----

export function createExplorerHttpTransport(deps: TransportDeps): ExplorerHttpTransport {
  const get = createHttpsGet(deps);
  async function send(request: ExplorerHttpRequest, signal: AbortSignal): Promise<ExplorerHttpResponse> {
    const path = admittedPath(request);
    if (path === null) return { kind: "failure", failure: "origin_denied" };
    const { operation, url, maxResponseBytes, timeoutMs } = request;
    const r = await get({ host: HOST, path, maxResponseBytes, timeoutMs, accepts: (headers) => isFresh(headers, operation) }, signal);
    if (r.kind === "refused") throw new Error("explorer_reply_refused");
    return r.kind === "failure" ? r : { ...r, finalUrl: url, redirected: false };
  }
  return Object.freeze({ send });
}
