// Tool descriptors and deterministic dispatch (S:37-115, R:52-80). Transport-neutral: no SDK, stream or process
// access. The Evidence Client, its two parsers, the build identity and the scheduler are injected; this module imports
// nothing from the client at runtime. No handles, cache or evidence state survive a call.
import type { Admission, Scheduler } from "./admission.ts";
import { createAdmission, supervise, withinBudget } from "./admission.ts";
import type { Outcome, RequestBinding, ToolResult } from "./project.ts";
import {
  boundResult, buildResult, deadlineOutcome, deniedOutcome, invalidInputOutcome, projectCapabilities, projectClientOutcome,
  reportUnavailableOutcome, serverOutcome, UNBOUND, verifyUnsupportedOutcome,
} from "./project.ts";
import type { JsonSchema, Network, ToolName } from "./schemas.ts";
import {
  conforms, deepFreeze, EMPTY_INPUT_SCHEMA, LIMITS, NETWORKS, OUTPUT_SCHEMAS, REF_INPUT_SCHEMA, SEARCH_INPUT_SCHEMA,
  SERVER_NAME, SERVER_VERSION_PATTERN, TOOL_NAMES, TRANSPORT_FAILURES,
} from "./schemas.ts";

// ---- Descriptors ----

export interface ToolDescriptor {
  readonly name: ToolName;
  readonly description: string;
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly annotations: { readonly readOnlyHint: true; readonly destructiveHint: false; readonly openWorldHint: boolean };
  // True for tools 4 and 5: neither schema carries a stability promise (R#4). Core metadata, not a wire field.
  readonly provisional: boolean;
}

const descriptor = (
  name: ToolName, description: string, inputSchema: JsonSchema, openWorldHint: boolean, provisional: boolean,
): ToolDescriptor => ({
  name, description, inputSchema, outputSchema: OUTPUT_SCHEMAS[name],
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint }, provisional,
});

// Fixed order, static text. Nothing here is ever built from evidence, input or a client reply.
export const TOOLS: readonly ToolDescriptor[] = deepFreeze([
  descriptor(
    "vera.get_capabilities",
    "Reports which Vera Anchor public evidence operations, networks and limits this server supports. Local; no network access.",
    EMPTY_INPUT_SCHEMA, false, false,
  ),
  descriptor(
    "vera.search_public_evidence",
    "Searches Vera Anchor Explorer for public Datasets on one explicitly named network, only once that network is qualified "
    + "for search. Results are unchecked discovery candidates reported by Explorer. Not verification.",
    SEARCH_INPUT_SCHEMA, true, false,
  ),
  descriptor(
    "vera.resolve_public_evidence",
    "Reads what Explorer currently reports about the publication of one exact Dataset version on one explicitly named "
    + "network, only once that network is qualified for resolve. Reads the active version and answers only on an exact "
    + "version match. A publication observation only. Not verification.",
    REF_INPUT_SCHEMA, true, false,
  ),
  descriptor(
    "vera.verify_public_evidence",
    "Not supported in this version. For an admitted valid reference it always returns an unsupported outcome and performs "
    + "no check. Input and output schemas are provisional.",
    REF_INPUT_SCHEMA, false, true,
  ),
  descriptor(
    "vera.build_verification_report",
    "Not supported in this version. For an admitted valid reference it always returns report_unavailable and builds no "
    + "report. Input and output schemas are provisional.",
    REF_INPUT_SCHEMA, false, true,
  ),
]);

// ---- Qualification gate (S:108-115, R:60) ----

export interface QualificationFlags {
  readonly testnet: { readonly search: boolean; readonly resolve: boolean };
  readonly mainnet: { readonly search: boolean; readonly resolve: boolean };
}

// Release state: search is qualified on both networks, resolve on neither. Not settable by argument, environment or
// file; changing it is a code change with a new capabilities version (S:109-110, R:105).
export const QUALIFIED: QualificationFlags = deepFreeze({
  testnet: { search: true, resolve: false },
  mainnet: { search: true, resolve: false },
});

// ---- Injected boundary ----

// The narrowest structural view of the Evidence Client this package needs. `resolve` is deliberately absent.
export interface EvidenceClientPort {
  readonly capabilities: unknown;
  search(input: unknown, signal: AbortSignal): Promise<unknown>;
  resolvePublication(ref: unknown, signal: AbortSignal): Promise<unknown>;
}

export type Parsed =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: { readonly code: string; readonly field: string | null } };

export interface CoreDeps {
  readonly client: EvidenceClientPort;
  // The client's own parsers (validate.ts). They decide; the schemas only advertise (R:68).
  readonly parseSearchInput: (input: unknown) => Parsed;
  readonly parseDatasetRef: (input: unknown) => Parsed;
  // Build identity: name must be SERVER_NAME, version a build-time literal.
  readonly identity: { readonly name: string; readonly version: string };
  readonly scheduler: Scheduler;
}

export interface CallOptions {
  // The request's cancellation signal.
  readonly signal?: AbortSignal;
  // Set by the frame guard when the `limit` number token was not exactly representable (R:86).
  readonly limitInexact?: boolean;
  // Set by the transport adapter, never from a tool argument: monotonic time, on the injected scheduler's clock, at
  // which the request arrived. The budget runs from here (R:77). Without it the clock is read when call() runs. A value
  // that is not finite or is later than now is a fixed error.
  readonly receivedAt?: number;
}

export type CallOutcome =
  | { readonly kind: "result"; readonly result: ToolResult }
  // Malformed call, unknown tool or non-object arguments (-32602); failed fallback (-32603). Fixed, no detail.
  | { readonly kind: "rpc_error"; readonly code: -32602 | -32603 }
  // Cancelled before the response was fixed here: nothing is sent for this request (R:80).
  | { readonly kind: "suppressed" };

export interface EvidenceCore {
  readonly tools: readonly ToolDescriptor[];
  readonly admission: Admission;
  // Never rejects and never throws. Validation and admission run synchronously, before the first await.
  call(name: unknown, args?: unknown, options?: CallOptions): Promise<CallOutcome>;
}

export type CoreConstruction =
  | { readonly ok: true; readonly core: EvidenceCore }
  | { readonly ok: false; readonly reason: "deps_invalid" | "identity_invalid" | "capabilities_invalid" | "capabilities_mismatch" };

const RPC_INVALID_PARAMS: CallOutcome = Object.freeze({ kind: "rpc_error", code: -32602 });
const RPC_INTERNAL: CallOutcome = Object.freeze({ kind: "rpc_error", code: -32603 });
const SUPPRESSED: CallOutcome = Object.freeze({ kind: "suppressed" });

// ---- Argument intake ----

function isArgumentsObject(v: unknown): v is object {
  try {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const proto: unknown = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function dataValue(o: object, key: string): unknown {
  try {
    const d = Object.getOwnPropertyDescriptor(o, key);
    return d !== undefined && "value" in d ? d.value : undefined;
  } catch {
    return undefined;
  }
}

function hasAnyKey(o: object): boolean {
  try { return Reflect.ownKeys(o).length > 0; } catch { return true; }
}

const isNetwork = (v: unknown): v is Network => typeof v === "string" && (NETWORKS as readonly string[]).includes(v);

type Validation =
  | { readonly ok: true; readonly bound: RequestBinding; readonly value: unknown }
  | { readonly ok: false; readonly outcome: Outcome };

const rejected = (code: unknown, field: unknown): Validation => ({ ok: false, outcome: invalidInputOutcome(code, field) });

function readParsed(parse: (input: unknown) => Parsed, args: object): Validation {
  let p: Parsed;
  try { p = parse(args); } catch { return rejected("input_unreadable", null); }
  if (p.ok !== true) return rejected(p.error.code, p.error.field);
  const v = p.value;
  if (v === null || typeof v !== "object") return rejected("input_unreadable", null);
  const network = dataValue(v, "network");
  if (!isNetwork(network)) return rejected("network_invalid", "network");
  const key = dataValue(v, "datasetKey");
  const version = dataValue(v, "datasetVersionId");
  const limit = dataValue(v, "limit");
  return {
    ok: true,
    value: v,
    bound: {
      network,
      datasetKey: typeof key === "string" ? key : null,
      datasetVersionId: typeof version === "string" ? version : null,
      limit: typeof limit === "number" ? limit : null,
    },
  };
}

// The combined gate (R:68). The parsed value, not the caller's object, is what goes on to the client.
function validate(tool: ToolName, args: object, deps: CoreDeps, limitInexact: boolean): Validation {
  if (tool === "vera.get_capabilities") {
    return hasAnyKey(args) ? rejected("unknown_field", null) : { ok: true, bound: UNBOUND, value: null };
  }
  if (tool === "vera.search_public_evidence") {
    const q = dataValue(args, "q");
    if (typeof q === "string" && q.length > LIMITS.rawQueryMaxUnits) return rejected("query_length", "q");
    const v = readParsed(deps.parseSearchInput, args);
    // A fraction that JSON number conversion rounded to an integer is still not an integer.
    if (v.ok && limitInexact) return rejected("limit_invalid", "limit");
    return v;
  }
  return readParsed(deps.parseDatasetRef, args);
}

// ---- Core ----

export function createCore(deps: CoreDeps): CoreConstruction {
  return createGatedCore(deps, QUALIFIED);
}

// The flags parameter is a test boundary for simulated qualification. Production passes QUALIFIED only (serve.ts).
export function createGatedCore(deps: CoreDeps, flags: QualificationFlags): CoreConstruction {
  let capabilities: Outcome;
  let advertised: { readonly [N in Network]: { readonly operations: { readonly [K in "search" | "resolve"]: { readonly supported: unknown } } } };
  let gate: QualificationFlags;
  try {
    if (typeof deps.client.search !== "function" || typeof deps.client.resolvePublication !== "function") throw new TypeError();
    if (typeof deps.parseSearchInput !== "function" || typeof deps.parseDatasetRef !== "function") throw new TypeError();
    const s = deps.scheduler;
    if (typeof s.now !== "function" || typeof s.set !== "function" || typeof s.clear !== "function") throw new TypeError();
    const flag = (n: Network, op: "search" | "resolve"): boolean => {
      const v = flags[n][op];
      if (typeof v !== "boolean") throw new TypeError();
      return v;
    };
    gate = deepFreeze({
      testnet: { search: flag("testnet", "search"), resolve: flag("testnet", "resolve") },
      mainnet: { search: flag("mainnet", "search"), resolve: flag("mainnet", "resolve") },
    });
    const { name, version } = deps.identity;
    if (name !== SERVER_NAME || !conforms({ type: "string", maxLength: 64, pattern: SERVER_VERSION_PATTERN }, version)) {
      return { ok: false, reason: "identity_invalid" };
    }
    const projected = projectCapabilities({ name, version }, deps.client.capabilities);
    if (projected === null) return { ok: false, reason: "capabilities_invalid" };
    capabilities = projected;
    advertised = (capabilities.client as { networks: typeof advertised }).networks;
  } catch {
    return { ok: false, reason: "deps_invalid" };
  }
  // What the client advertises must equal the gate for each operation on each network, so that nothing is advertised
  // that a call would be refused for, or the reverse. `enabled` follows from the two (closed schema, R:61).
  for (const n of NETWORKS) {
    for (const op of ["search", "resolve"] as const) {
      if (advertised[n].operations[op].supported !== gate[n][op]) return { ok: false, reason: "capabilities_mismatch" };
    }
  }
  // Built and validated once: the same bytes for the life of the process.
  const capabilitiesResult = buildResult("vera.get_capabilities", UNBOUND, capabilities);
  if (capabilitiesResult === null || capabilitiesResult.structuredContent.outcome.kind !== "capabilities") {
    return { ok: false, reason: "capabilities_invalid" };
  }

  const { client, scheduler } = deps;
  const admission = createAdmission(scheduler);
  const aborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;
  // Exactly the client's 429 value after projection: a reply that would be refused as out of contract starts nothing.
  const isUpstreamRateLimit = (o: Outcome | null): boolean => (
    o !== null && o.kind === "transport" && o.failure === "rate_limited" && o.retryable === TRANSPORT_FAILURES.rate_limited
  );

  function finish(tool: ToolName, bound: RequestBinding, outcome: Outcome): CallOutcome {
    const built = buildResult(tool, bound, outcome);
    const result = built === null ? null : boundResult(built);
    return result === null ? RPC_INTERNAL : { kind: "result", result };
  }

  async function read(
    tool: "vera.search_public_evidence" | "vera.resolve_public_evidence", bound: RequestBinding, value: unknown,
    startedAt: number, signal: AbortSignal | undefined, release: () => void,
  ): Promise<CallOutcome> {
    // The reply as projected in the settlement step. Read from the client value once, there and nowhere else.
    const settled: { reply: Outcome | null } = { reply: null };
    const s = await supervise({
      scheduler, startedAt, budgetMs: LIMITS.deadlineMs, signal,
      // Asked immediately before the client call, on the one clock sample already judged for cancellation and budget:
      // process cooldown, then the bucket. True charges the one token, so a read that is never dispatched is never
      // charged (R:76).
      admit: (now) => admission.admitRead(now),
      run: (downstream) => {
        // The validated input is handed over once and not kept here while the read is live.
        const input = value;
        value = undefined;
        return tool === "vera.search_public_evidence" ? client.search(input, downstream) : client.resolvePublication(input, downstream);
      },
      // The settlement step. A valid upstream 429 starts the process-wide cooldown (S:132) here, before the permit
      // is returned, so no call can take the freed capacity ahead of it. A late 429 counts as well: Explorer said
      // it, whether or not this caller still waits. Retry-After belongs to the Node transport (R:103).
      onSettled: (settlement) => {
        try {
          if (settlement?.kind === "value") {
            settled.reply = projectClientOutcome(settlement.value);
            if (isUpstreamRateLimit(settled.reply)) admission.cooldown(LIMITS.defaultCooldownMs);
          }
        } finally {
          release();
        }
      },
    });
    if (s.kind === "cancelled") return SUPPRESSED;
    let done: CallOutcome;
    if (s.kind === "failed") {
      // A scheduler fault: one fixed error, nothing of the fault (R:72).
      done = RPC_INTERNAL;
    } else if (s.kind === "expired") {
      done = finish(tool, bound, deadlineOutcome());
    } else {
      done = finish(tool, bound, s.kind === "refused"
        ? serverOutcome("rate_limited")
        : (s.kind === "value" ? settled.reply : null) ?? serverOutcome("internal_error"));
      // The budget runs through result preparation, for a refusal too: recheck it, and never restart it (R:78).
      try {
        if (!withinBudget(scheduler.now(), startedAt, LIMITS.deadlineMs)) done = finish(tool, bound, deadlineOutcome());
      } catch {
        done = RPC_INTERNAL;
      }
    }
    // Cancellation before the response is fixed suppresses every reply, even a deadline result or a fault (R:80).
    return aborted(signal) ? SUPPRESSED : done;
  }

  function dispatch(name: unknown, args: unknown, options: CallOptions | undefined): CallOutcome | Promise<CallOutcome> {
    let startedAt: number | null;
    try {
      const now = scheduler.now();
      const at = options?.receivedAt;
      startedAt = at === undefined ? now : (typeof at === "number" && Number.isFinite(at) && at <= now ? at : null);
    } catch {
      startedAt = null;
    }
    const signal = options?.signal;
    if (signal !== undefined && !(signal instanceof AbortSignal)) return RPC_INTERNAL;
    // A clock fault at intake is a fixed error, but a cancelled request is never answered (R:80).
    if (startedAt === null) return aborted(signal) ? SUPPRESSED : RPC_INTERNAL;
    if (typeof name !== "string" || !(TOOL_NAMES as readonly string[]).includes(name)) return RPC_INVALID_PARAMS;
    const tool = name as ToolName;
    const input = args === undefined ? {} : args;
    if (!isArgumentsObject(input)) return RPC_INVALID_PARAMS;
    if (aborted(signal)) return SUPPRESSED;

    const v = validate(tool, input, deps, options?.limitInexact === true);
    // Cancelled while the arguments were read: no reply, not even a refusal.
    if (aborted(signal)) return SUPPRESSED;
    if (!v.ok) return finish(tool, UNBOUND, v.outcome);
    const { bound } = v;

    // Every admitted call takes a permit, local ones included, before any handler runs (R:75).
    const permit = admission.tryAcquire();
    if (permit === null) return finish(tool, bound, serverOutcome("busy"));
    let handedOff = false;
    try {
      if (tool === "vera.get_capabilities") return { kind: "result", result: capabilitiesResult as ToolResult };
      if (tool === "vera.verify_public_evidence") return finish(tool, bound, verifyUnsupportedOutcome());
      if (tool === "vera.build_verification_report") return finish(tool, bound, reportUnavailableOutcome());

      // Qualification first (R:60). A blocked read touches no client method, token or timer. For an eligible read
      // the order continues inside read: elapsed budget, then cooldown, then bucket, charged only at dispatch (R:76-78).
      const q = gate[bound.network as Network];
      if (!q.search && !q.resolve) return finish(tool, bound, deniedOutcome("network_disabled"));
      if (!(tool === "vera.search_public_evidence" ? q.search : q.resolve)) return finish(tool, bound, deniedOutcome("operation_disabled"));
      handedOff = true;
      return read(tool, bound, v.value, startedAt, signal, () => permit.release());
    } finally {
      if (!handedOff) permit.release();
    }
  }

  function call(name: unknown, args?: unknown, options?: CallOptions): Promise<CallOutcome> {
    try {
      return Promise.resolve(dispatch(name, args, options)).catch(() => RPC_INTERNAL);
    } catch {
      return Promise.resolve(RPC_INTERNAL);
    }
  }

  return { ok: true, core: Object.freeze({ tools: TOOLS, admission, call }) };
}
