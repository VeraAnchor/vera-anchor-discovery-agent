// Public Explorer Dataset client (03:44-68). Injected transport and receipt clock, client-owned deadline. One GET per
// operation, no retry, no pagination follow, no substitution. Outputs are fresh, allowlisted and deeply frozen.
import type {
  Capabilities, ClientOutcome, DatasetPublicationObservation, DatasetRef, ExplorerDatasetObservation, ExplorerSourceOutcome,
  Network, PublicationLocator, UncheckedClaim, ValidationError, Validated,
} from "./contracts.ts";
import {
  DATASET_KEY_PATTERN, EVIDENCE_TYPE, NETWORKS, NOT_INDEPENDENTLY_CHECKED, RESOLUTION_LIMITATIONS, UNCHECKED_CLAIMS,
  UUID_PATTERN,
} from "./contracts.ts";
import { createCapabilities } from "./capabilities.ts";
import type { Deadline, Scheduler } from "./deadline.ts";
import { SYSTEM_SCHEDULER } from "./deadline.ts";
import { deepFreeze, fail, hasHostileControl, isError, isWellFormedUtf16, pass, readClosed } from "./internal.ts";
import { tokenInteger } from "./json.ts";
import { requiredMirrorSkip } from "./observation.ts";
import { admitOperation, clientOutcome, staleReference } from "./outcomes.ts";
import type { PublicationGroup } from "./publication.ts";
import { readPublicationGroup, selectPublication } from "./publication.ts";
import { createPublicationObservation, incompletePublicationReason } from "./publication-observation.ts";
import type { ExplorerHttpRequest, GateResult, TransportOutcome } from "./transport.ts";
import {
  detailUrl, dispatch, EXPLORER_DEADLINE_MS, explorerWebUrl, headerValues, NETWORK_HEADER, searchUrl,
} from "./transport.ts";
import { datasetKeyError, parseDatasetRef, parseSearchInput } from "./validate.ts";

// ---- Closed output vocabulary (proposed, client layer; never SDK codes) ----

export const EXPLORER_GATE_REASONS = Object.freeze({
  not_found: Object.freeze(["active_manifest_not_found"] as const),
  unavailable: Object.freeze(["network_unconfirmed", "response_invalid", "identity_unavailable", "enabled_state_unavailable"] as const),
  conflict: Object.freeze(["network_header_mismatch", "response_network_mismatch", "dataset_key_mismatch", "page_inconsistent"] as const),
} as const);
export type ExplorerGateStatus = keyof typeof EXPLORER_GATE_REASONS;
export type ExplorerGateReason = (typeof EXPLORER_GATE_REASONS)[ExplorerGateStatus][number];

// A completed Explorer read whose content failed a client gate. Carries no upstream data.
export interface ExplorerGateOutcome {
  readonly kind: "source";
  readonly source: "explorer";
  readonly layer: "client_gate";
  readonly status: ExplorerGateStatus;
  readonly reasonCode: ExplorerGateReason;
}

export const SEARCH_LIMITATIONS = Object.freeze([
  "explorer_claims_only", "single_page", "not_verification", "origin_unauthenticated", "freshness_unknown",
] as const);
export const RESOLUTION_GAPS = Object.freeze([
  "publication_unavailable", "version_publication_unavailable", "message_locator_unavailable", "mirror_not_observed",
] as const);
export type ResolutionGap = (typeof RESOLUTION_GAPS)[number];

export const TITLE_MAX_UNITS = 256;
const CURSOR = /^[A-Za-z0-9_-]{1,2048}$/;
const HEX512 = /^[0-9a-f]{128}$/;
const INT32_MAX = 2_147_483_647;
const ISO_INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;

export interface Receipt {
  readonly source: "explorer";
  // Client receipt time after the full read, from the injected clock. Not origin state or freshness.
  readonly receivedAt: string;
}

export interface SearchCandidate {
  readonly ref: DatasetRef;
  readonly title: string | null;
  readonly explorerUrl: string;
  readonly check: typeof NOT_INDEPENDENTLY_CHECKED;
}

export interface SearchResults {
  readonly kind: "search_results";
  readonly network: Network;
  readonly candidates: readonly SearchCandidate[];
  readonly hasMore: boolean;
  readonly excluded: boolean;
  readonly receipt: Receipt;
  readonly check: typeof NOT_INDEPENDENTLY_CHECKED;
  readonly limitations: readonly (typeof SEARCH_LIMITATIONS)[number][];
}

export interface ActiveResolution {
  readonly kind: "resolution";
  readonly mode: "active_version_snapshot";
  readonly observation: ExplorerDatasetObservation;
  readonly publicationScope: "dataset_version" | "dataset" | null;
  readonly mirrorEligible: boolean;
  readonly incomplete: ClientOutcome | null;
  readonly gaps: readonly ResolutionGap[];
  readonly explorerUrl: string;
  readonly receipt: Receipt;
  readonly check: typeof NOT_INDEPENDENTLY_CHECKED;
  readonly uncheckedClaims: readonly UncheckedClaim[];
  readonly limitations: readonly (typeof RESOLUTION_LIMITATIONS)[number][];
}

// The observation holds only Explorer facts. The receipt says when this client read them.
export interface PublicationResolution {
  readonly kind: "publication_resolution";
  readonly observation: DatasetPublicationObservation;
  readonly receipt: Receipt;
}

export interface InvalidInput { readonly kind: "invalid_input"; readonly error: ValidationError }
export interface Cancelled { readonly kind: "cancelled" }

export type SearchOutcome = SearchResults | InvalidInput | ClientOutcome | Cancelled | TransportOutcome | ExplorerGateOutcome;
export type ResolveOutcome = ActiveResolution | InvalidInput | ClientOutcome | Cancelled | TransportOutcome | ExplorerGateOutcome;
export type ResolvePublicationOutcome = PublicationResolution | Exclude<ResolveOutcome, ActiveResolution>;

export interface ExplorerDatasetClient {
  readonly capabilities: Capabilities;
  search(input: unknown, signal?: AbortSignal): Promise<SearchOutcome>;
  resolve(ref: unknown, signal?: AbortSignal): Promise<ResolveOutcome>;
  resolvePublication(ref: unknown, signal?: AbortSignal): Promise<ResolvePublicationOutcome>;
}

// ---- Helpers ----

function gate(status: ExplorerGateStatus, reasonCode: ExplorerGateReason): ExplorerGateOutcome {
  if (!(EXPLORER_GATE_REASONS[status] as readonly string[]).includes(reasonCode)) throw new TypeError("evidence-client: invalid gate outcome");
  return deepFreeze({ kind: "source" as const, source: "explorer" as const, layer: "client_gate" as const, status, reasonCode });
}
const invalidInput = (error: ValidationError): InvalidInput => deepFreeze({ kind: "invalid_input" as const, error: { ...error } });
const cancelled = (): Cancelled => deepFreeze({ kind: "cancelled" as const });

// Own enumerable data property of a parsed JSON object; undefined when absent.
function own(o: object, key: string): { present: boolean; value: unknown } {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d !== undefined && "value" in d && d.enumerable === true ? { present: true, value: d.value } : { present: false, value: undefined };
}
const isPlainObject = (v: unknown): v is object => v !== null && typeof v === "object" && !Array.isArray(v);
const isNetwork = (v: unknown): v is Network => typeof v === "string" && (NETWORKS as readonly string[]).includes(v);
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_PATTERN.test(v);
// Positive int32 from a number token, or null.
const readInt32 = (v: unknown): number | null => tokenInteger(v, INT32_MAX) || null;
const isRegistryKey = (v: unknown): v is string => typeof v === "string" && DATASET_KEY_PATTERN.test(v);

// Inert bounded title or null (03:62). Never interpreted; escaping happens at the rendering sink.
export function projectTitle(v: unknown): string | null {
  if (typeof v !== "string" || v.length < 1 || v.length > TITLE_MAX_UNITS) return null;
  if (!isWellFormedUtf16(v) || hasHostileControl(v)) return null;
  return v;
}

// Exactly one well-formed network declaration (03:52). Missing, duplicate or malformed: unavailable.
function networkHeaderGate(headers: readonly (readonly [string, string])[], network: Network): ExplorerGateOutcome | null {
  const values = headerValues(headers, NETWORK_HEADER);
  if (values.length !== 1 || !isNetwork(values[0])) return gate("unavailable", "network_unconfirmed");
  return values[0] === network ? null : gate("conflict", "network_header_mismatch");
}

// ---- Search page (03:53-54,62) ----

interface Row {
  readonly network: Network;
  readonly key: string;
  readonly datasetId: string;
  readonly versionId: string | null;
  readonly activeVersion: number | null;
  readonly visibility: string;
  readonly disabled: boolean;
  readonly deleted: boolean;
  readonly displayName: unknown;
}

function readRow(v: unknown): Row | null {
  if (!isPlainObject(v)) return null;
  const f = (k: string) => own(v, k);
  const net = f("hedera_network"), key = f("dataset_key"), did = f("dataset_id"), vid = f("dataset_version_id");
  const av = f("active_version"), vis = f("visibility"), dis = f("is_disabled"), del = f("deleted_at"), name = f("display_name");
  if (![net, key, did, vid, av, vis, dis, del, name].every((x) => x.present)) return null;
  if (!isNetwork(net.value) || !isRegistryKey(key.value) || !isUuid(did.value)) return null;
  if (vid.value !== null && !isUuid(vid.value)) return null;
  const activeVersion = readInt32(av.value);
  if (av.value !== null && activeVersion === null) return null;
  if (vid.value !== null && av.value === null) return null;
  if (typeof vis.value !== "string" || typeof dis.value !== "boolean") return null;
  if (del.value !== null && typeof del.value !== "string") return null;
  if (name.value !== null && typeof name.value !== "string") return null;
  return {
    network: net.value, key: key.value, datasetId: did.value, versionId: vid.value as string | null,
    activeVersion, visibility: vis.value, disabled: dis.value, deleted: del.value !== null,
    displayName: name.value,
  };
}

function projectPage(value: unknown, network: Network, limit: number, receipt: Receipt): SearchOutcome {
  if (!isPlainObject(value)) return gate("unavailable", "response_invalid");
  const net = own(value, "network"), items = own(value, "items"), count = own(value, "count"), cursor = own(value, "nextCursor");
  if (!net.present || !items.present || !count.present || !cursor.present) return gate("unavailable", "response_invalid");
  if (!isNetwork(net.value)) return gate("unavailable", "response_invalid");
  const list = items.value;
  if (!Array.isArray(list)) return gate("unavailable", "response_invalid");
  if (tokenInteger(count.value, Number.MAX_SAFE_INTEGER) !== list.length || list.length > limit) return gate("unavailable", "response_invalid");
  const c = cursor.value;
  if (c !== null && (typeof c !== "string" || !CURSOR.test(c) || list.length !== limit)) return gate("unavailable", "response_invalid");

  // Validate the full consumed shape of every row before any scope or identity comparison.
  const rows: Row[] = [];
  for (const item of list) {
    const r = readRow(item);
    if (r === null) return gate("unavailable", "response_invalid");
    rows.push(r);
  }
  if (net.value !== network || rows.some((r) => r.network !== network)) return gate("conflict", "response_network_mismatch");
  if (rows.some((r) => r.visibility !== "public" || r.deleted)) return clientOutcome("denied", "public_scope_denied");

  const byKey = new Map<string, Row>();
  const keyByDataset = new Map<string, string>();
  const keyByVersion = new Map<string, string>();
  for (const r of rows) {
    const prior = byKey.get(r.key);
    if (prior !== undefined && (prior.datasetId !== r.datasetId || prior.versionId !== r.versionId
      || prior.activeVersion !== r.activeVersion || prior.disabled !== r.disabled || prior.displayName !== r.displayName)) {
      return gate("conflict", "page_inconsistent");
    }
    byKey.set(r.key, r);
    const dk = keyByDataset.get(r.datasetId);
    if (dk !== undefined && dk !== r.key) return gate("conflict", "page_inconsistent");
    keyByDataset.set(r.datasetId, r.key);
    if (r.versionId !== null) {
      const vk = keyByVersion.get(r.versionId);
      if (vk !== undefined && vk !== r.key) return gate("conflict", "page_inconsistent");
      keyByVersion.set(r.versionId, r.key);
    }
  }

  const candidates: SearchCandidate[] = [];
  const seen = new Set<string>();
  let excluded = false;
  for (const r of rows) {
    // Disabled, null-version and client-unsupported keys (reserved names, "..") are skipped, never issued.
    if (r.disabled || r.versionId === null || datasetKeyError(r.key) !== null) { excluded = true; continue; }
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    candidates.push({
      ref: { type: EVIDENCE_TYPE, network, datasetKey: r.key, datasetVersionId: r.versionId },
      title: projectTitle(r.displayName),
      explorerUrl: explorerWebUrl(network, r.key),
      check: NOT_INDEPENDENTLY_CHECKED,
    });
  }
  return deepFreeze({
    kind: "search_results" as const, network, candidates, hasMore: c !== null, excluded, receipt: { ...receipt },
    check: NOT_INDEPENDENTLY_CHECKED, limitations: [...SEARCH_LIMITATIONS],
  });
}

// ---- Active detail (03:55-58,63-68) ----

type ResolvedExplorer = Extract<ExplorerSourceOutcome, { status: "resolved" }>;

// Explorer wire parsing and gates. Everything after this works on the normalized source outcome only.
function readDetail(value: unknown, ref: DatasetRef): ResolvedExplorer | ExplorerGateOutcome | ClientOutcome {
  if (!isPlainObject(value)) return gate("unavailable", "response_invalid");
  const f = (k: string) => own(value, k);
  // SDK priority: row network syntax, key syntax and presence, then the remaining consumed fields (02:60).
  const net = f("hedera_network");
  if (!isNetwork(net.value)) return gate("unavailable", "response_invalid");
  const key = f("dataset_key");
  if (!isRegistryKey(key.value)) return gate("unavailable", "response_invalid");
  const did = f("dataset_id"), vid = f("dataset_version_id");
  if (!isUuid(did.value) || !isUuid(vid.value)) return gate("unavailable", "identity_unavailable");
  const version = readInt32(f("version").value), fp = f("dataset_fingerprint"), mh = f("manifest_hash");
  if (version === null) return gate("unavailable", "identity_unavailable");
  if (typeof fp.value !== "string" || !HEX512.test(fp.value)) return gate("unavailable", "response_invalid");
  if (!mh.present || (mh.value !== null && (typeof mh.value !== "string" || !HEX512.test(mh.value)))) {
    return gate("unavailable", "response_invalid");
  }
  const vis = f("visibility");
  if (typeof vis.value !== "string") return gate("unavailable", "response_invalid");
  const dis = f("is_disabled");
  if (dis.present && typeof dis.value !== "boolean") return gate("unavailable", "response_invalid");
  // Absent deleted_at relies on the detail route's undeleted join (03:55); a present value must be null or a string.
  const del = f("deleted_at");
  if (del.present && del.value !== null && typeof del.value !== "string") return gate("unavailable", "response_invalid");
  const vg = readPublicationGroup(value, "dataset_version");
  const dg = readPublicationGroup(value, "dataset");
  if (vg === "invalid" || dg === "invalid") return gate("unavailable", "response_invalid");

  // Scope and identity comparisons only after the full shape is valid.
  if (net.value !== ref.network) return gate("conflict", "response_network_mismatch");
  if (key.value !== ref.datasetKey) return gate("conflict", "dataset_key_mismatch");
  if (vis.value !== "public" || vg === "nonpublic" || dg === "nonpublic") return clientOutcome("denied", "public_scope_denied");
  if (del.present && del.value !== null) return clientOutcome("denied", "public_scope_denied");
  if (dis.value === true) return clientOutcome("denied", "public_scope_denied");
  // Never infer enabled state from a 200 (03:55).
  if (dis.value !== false) return gate("unavailable", "enabled_state_unavailable");
  if (vid.value !== ref.datasetVersionId) return staleReference();

  const publication: PublicationLocator | null = selectPublication(
    ref.network, vg as PublicationGroup, dg as PublicationGroup, vid.value, did.value,
  );
  const observation: ExplorerDatasetObservation = {
    ref: { ...ref }, datasetId: did.value, version, datasetFingerprint: fp.value,
    manifestHash: mh.value as string | null, publication,
  };
  return { source: "explorer", status: "resolved", reasonCode: null, observation };
}

function projectResolution(explorer: ResolvedExplorer, ref: DatasetRef, receipt: Receipt): ActiveResolution {
  const { observation } = explorer;
  const { publication } = observation;
  const incompleteReason = incompletePublicationReason(explorer);
  const gaps: ResolutionGap[] = incompleteReason === null ? [] : [incompleteReason];
  gaps.push("mirror_not_observed");
  return deepFreeze({
    kind: "resolution" as const,
    mode: "active_version_snapshot" as const,
    observation,
    publicationScope: publication === null ? null : publication.entityKind,
    mirrorEligible: requiredMirrorSkip(explorer) === null,
    incomplete: incompleteReason === null ? null : clientOutcome("incomplete", incompleteReason),
    gaps,
    explorerUrl: explorerWebUrl(ref.network, ref.datasetKey),
    receipt: { ...receipt },
    check: NOT_INDEPENDENTLY_CHECKED,
    uncheckedClaims: [...UNCHECKED_CLAIMS],
    limitations: [...RESOLUTION_LIMITATIONS],
  });
}

function projectPublication(explorer: ResolvedExplorer, ref: DatasetRef, receipt: Receipt): ResolvePublicationOutcome {
  const made = createPublicationObservation({ ref, explorer });
  // Unreachable while readDetail is at least as strict as the observation contract; fails closed if that changes.
  if (!made.ok) return gate("unavailable", "response_invalid");
  if (made.value.kind === "client") return made.value;
  return deepFreeze({ kind: "publication_resolution" as const, observation: made.value, receipt: { ...receipt } });
}

// ---- Client ----

type Send = (request: ExplorerHttpRequest, signal: AbortSignal) => unknown;
type Now = () => unknown;

function readFunctionHolder(value: unknown, name: string, field: string): ((...a: never[]) => unknown) | ValidationError {
  const f = readClosed(value, [name], field);
  if (isError(f)) return f;
  const fn = f.get(name);
  return typeof fn === "function" ? (fn as (...a: never[]) => unknown) : { code: "wrong_type", field: `${field}.${name}` };
}

function readReceipt(now: Now): Receipt {
  let t: unknown;
  try { t = now(); } catch { throw new TypeError("evidence-client: invalid clock"); }
  if (typeof t !== "string" || !ISO_INSTANT.test(t)) throw new TypeError("evidence-client: invalid clock");
  return { source: "explorer", receivedAt: t };
}

function readDeadlineMs(value: unknown): number | ValidationError {
  if (typeof value !== "number") return { code: "wrong_type", field: "deadlineMs" };
  if (!Number.isInteger(value) || value < EXPLORER_DEADLINE_MS.min || value > EXPLORER_DEADLINE_MS.max) {
    return { code: "value_invalid", field: "deadlineMs" };
  }
  return value;
}

const isAborted = (signal: unknown): boolean => signal instanceof AbortSignal && signal.aborted;

const isExpired = (outcome: unknown): boolean =>
  isPlainObject(outcome) && own(outcome, "kind").value === "transport" && own(outcome, "failure").value === "deadline_exceeded";

// Whether the caller's abort replaces this outcome. It replaces every outcome except an elapsed deadline: by then the
// transport had not settled, and cancelled would hide a read that may still be running.
const cancels = (signal: unknown, outcome: unknown): boolean => isAborted(signal) && !isExpired(outcome);

// Links a caller signal to a client-owned one; the transport only ever sees the client-owned signal.
// A listener on the caller's signal is not enough: an earlier one can stop the event and leave the transport reading.
// AbortSignal.any follows the caller's abort state itself, and nothing else can reach that dependent signal. The
// extra controller keeps the caller's abort reason out of the transport.
// Cancellation is terminal: once the caller's signal is aborted, any outcome but an elapsed deadline is dropped.
async function withSignal<T>(signal: unknown, run: (ctl: AbortController) => Promise<T>): Promise<T | Cancelled | InvalidInput> {
  if (signal !== undefined && !(signal instanceof AbortSignal)) return invalidInput({ code: "wrong_type", field: "signal" });
  if (signal?.aborted === true) return cancelled();
  const ctl = new AbortController();
  const link = signal === undefined ? undefined : AbortSignal.any([signal]);
  const onAbort = () => ctl.abort();
  link?.addEventListener("abort", onAbort, { once: true });
  try {
    const outcome = await run(ctl);
    return cancels(signal, outcome) ? cancelled() : outcome;
  } finally {
    link?.removeEventListener("abort", onAbort);
  }
}

function gateFailure(g: Exclude<GateResult, { kind: "body" }>): Cancelled | TransportOutcome | ExplorerGateOutcome {
  if (g.kind === "cancelled") return cancelled();
  if (g.kind === "not_found") return gate("not_found", "active_manifest_not_found");
  return g;
}

// Options: { transport: { send }, clock: { now }, networks?: { testnet?, mainnet? }, deadlineMs? }. Closed; networks
// default off, and each may name its operations (capabilities.ts). deadlineMs is a whole number within
// EXPLORER_DEADLINE_MS and bounds every operation.
export function createExplorerDatasetClient(options: unknown): Validated<ExplorerDatasetClient> {
  return createScheduledClient(options, SYSTEM_SCHEDULER);
}

// The scheduler is a test boundary. Not exported from the package root, and never read from options.
export function createScheduledClient(options: unknown, scheduler: Scheduler): Validated<ExplorerDatasetClient> {
  const top = readClosed(options, ["transport", "clock", "networks", "deadlineMs"], null);
  if (isError(top)) return fail(top.code, top.field);
  if (!top.has("transport")) return fail("missing_field", "transport");
  if (!top.has("clock")) return fail("missing_field", "clock");
  const transport = top.get("transport");
  const send = readFunctionHolder(transport, "send", "transport");
  if ("code" in send) return fail(send.code, send.field);
  const clock = top.get("clock");
  const now = readFunctionHolder(clock, "now", "clock");
  if ("code" in now) return fail(now.code, now.field);
  const caps = createCapabilities(top.has("networks") ? { networks: top.get("networks") } : {});
  if (!caps.ok) return fail(caps.error.code, caps.error.field);
  const capabilities = caps.value;
  const ms = top.has("deadlineMs") ? readDeadlineMs(top.get("deadlineMs")) : EXPLORER_DEADLINE_MS.default;
  if (typeof ms !== "number") return fail(ms.code, ms.field);
  const deadline: Deadline = Object.freeze({ scheduler, ms });
  const sendFn: Send = (request, signal) => Reflect.apply(send, transport, [request, signal]);
  const nowFn: Now = () => Reflect.apply(now, clock, []);

  async function search(input: unknown, signal?: AbortSignal): Promise<SearchOutcome> {
    const parsed = parseSearchInput(input);
    if (!parsed.ok) return invalidInput(parsed.error);
    const { network, q, limit } = parsed.value;
    const denied = admitOperation(capabilities, network, "search");
    if (denied) return denied;
    const outcome = await withSignal(signal, async (ctl) => {
      const g = await dispatch(sendFn, "search", network, searchUrl(network, q, limit), ctl, deadline);
      if (cancels(signal, g)) return cancelled();
      if (g.kind !== "body") return gateFailure(g);
      const receipt = readReceipt(nowFn);
      const h = networkHeaderGate(g.headers, network);
      if (h) return h;
      return projectPage(g.value, network, limit, receipt);
    });
    // Last check before this promise settles; the await above leaves a window after withSignal's own check.
    return cancels(signal, outcome) ? cancelled() : outcome;
  }

  type Failure = Exclude<ResolveOutcome, ActiveResolution>;
  // One detail GET for both resolve operations; they differ only in the projection of a resolved outcome.
  async function readActive<T>(
    input: unknown, signal: AbortSignal | undefined, project: (explorer: ResolvedExplorer, ref: DatasetRef, receipt: Receipt) => T,
  ): Promise<T | Failure> {
    const parsed = parseDatasetRef(input);
    if (!parsed.ok) return invalidInput(parsed.error);
    const ref = parsed.value;
    const denied = admitOperation(capabilities, ref.network, "resolve");
    if (denied) return denied;
    const outcome = await withSignal<T | Failure>(signal, async (ctl) => {
      const g = await dispatch(sendFn, "detail", ref.network, detailUrl(ref.network, ref.datasetKey), ctl, deadline);
      if (cancels(signal, g)) return cancelled();
      if (g.kind !== "body") return gateFailure(g);
      const receipt = readReceipt(nowFn);
      const h = networkHeaderGate(g.headers, ref.network);
      if (h) return h;
      const detail = readDetail(g.value, ref);
      return "kind" in detail ? detail : project(detail, ref, receipt);
    });
    // Last check before this promise settles; the await above leaves a window after withSignal's own check.
    return cancels(signal, outcome) ? cancelled() : outcome;
  }

  // Not async: another promise layer would reopen a window after readActive's last cancellation check.
  function resolve(input: unknown, signal?: AbortSignal): Promise<ResolveOutcome> {
    return readActive<ActiveResolution>(input, signal, projectResolution);
  }
  function resolvePublication(input: unknown, signal?: AbortSignal): Promise<ResolvePublicationOutcome> {
    return readActive<ResolvePublicationOutcome>(input, signal, projectPublication);
  }

  return pass({ capabilities, search, resolve, resolvePublication });
}
