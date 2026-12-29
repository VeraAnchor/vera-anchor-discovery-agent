// The Evidence Client's publication-observation resolver over the published verifier's Mirror resolver. Internal, and
// used through a resolution handle only. It checks the scope, renames fields, and supplies what the verifier leaves to its caller:
// a transport, cancellation and one deadline for the whole observation. Reading, reassembly, hashing and every judgement of
// a reply are the verifier's.
//
// It resolves to a source outcome with the verifier's own status and code. Anything that is not the source's word, such as a
// cancellation, is a rejection with one of the fixed codes below.
import { MIRROR_REASON_CODES, normalizeTransactionId, parseDatasetRef } from "@veraanchor/evidence-client";
import type {
  DatasetRef, MirrorSourceOutcome, PublicationLocator, PublicationObservationRequest, PublicationObservationResolver,
} from "@veraanchor/evidence-client";
import { resolveHederaPublicationV1 } from "@veraanchor/verifier/dataset";
import type { HederaPublicationObservationV1 } from "@veraanchor/verifier/dataset";
import { supervise } from "./admission.ts";
import { createMirrorTransport, MIRROR_LIMITS } from "./mirrorTransport.ts";
import type { MirrorFault, MirrorTransportDeps } from "./mirrorTransport.ts";
import { LIMITS } from "./schemas.ts";
import type { Budget } from "./transportNode.ts";

export type MirrorStop =
  | "cancelled"
  // The request is not one publication of exactly the Dataset version it names. Nothing was read.
  | "scope_invalid"
  | MirrorFault
  // The verifier threw, or returned something its contract does not allow.
  | "verifier_failed" | "inconsistent_result";

export class MirrorObservationError extends Error {
  readonly code: MirrorStop;
  constructor(code: MirrorStop) {
    super(code);
    this.name = "MirrorObservationError";
    this.code = code;
  }
}

const TOPIC = /^0\.0\.[1-9][0-9]*$/;

type Skipped = Extract<MirrorSourceOutcome, { status: "not_attempted" }>;
const skipped = (reasonCode: Skipped["reasonCode"]): Skipped => ({ source: "mirror", status: "not_attempted", reasonCode, observation: null });

interface Scope {
  readonly ref: DatasetRef;
  // As Explorer reported it. A malformed transaction reference stays: the verifier reports it, and no lookup is allowed for it.
  readonly publication: PublicationLocator & { readonly topicId: string; readonly sequenceNumber: number };
}

// Copies the request once, so that nothing the caller does to it later matters. Null when it does not hold together.
function readScope(request: PublicationObservationRequest): Scope | Skipped | null {
  try {
    const parsed = parseDatasetRef(request.ref);
    if (!parsed.ok) return null;
    const ref = parsed.value;
    const { network, entityKind, entityId, topicId, sequenceNumber, messageId, transactionId } = request.publication;
    if (network !== ref.network) return null;
    if (entityKind === "dataset") return skipped("DATASET_ONLY_PUBLICATION");
    if (entityKind !== "dataset_version" || entityId !== ref.datasetVersionId) return null;
    if (topicId === null && sequenceNumber === null && messageId === null) return skipped("MESSAGE_LOCATOR_UNAVAILABLE");
    if (typeof topicId !== "string" || topicId.length > 64 || !TOPIC.test(topicId)) return null;
    if (typeof sequenceNumber !== "number" || !Number.isSafeInteger(sequenceNumber) || sequenceNumber < 1) return null;
    if (messageId !== `${sequenceNumber}@${topicId}`) return null;
    if (transactionId !== null && (typeof transactionId !== "string" || transactionId.length < 1 || transactionId.length > 256)) return null;
    return { ref, publication: { network, entityKind, entityId, topicId, sequenceNumber, messageId, transactionId } };
  } catch {
    return null;
  }
}

const REQUIRED = Object.freeze([
  "hedera.topic_id", "hedera.sequence_number", "publication.message_sha3_512", "publication.message_bytes", "hedera.consensus_timestamp_exact",
]);
const TX_ID = "hedera.transaction_id";
const TX_TIME = "hedera.transaction_consensus_timestamp_exact";

// The verifier's result under the client's names. Null for a pairing, a subject or a fact list that is not the one
// resolver's: that is a fault here, never a finding about the source. The client checks the values again. Exported for tests:
// the published resolver returns none of these.
export function toOutcome(out: HederaPublicationObservationV1, { ref, publication: p }: Scope): MirrorSourceOutcome | null {
  const { status, reason_code: reason, observation: o } = out;
  if (status === "unavailable" || status === "conflict") {
    if (o !== null || reason === null || !(MIRROR_REASON_CODES[status] as readonly string[]).includes(reason)) return null;
    return { source: "mirror", status, reasonCode: reason, observation: null };
  }
  if (status !== "resolved" || reason !== null || o === null) return null;
  if (o.source !== "hedera_mirror" || o.resolver_id !== "hedera.mirror-rest.v1") return null;
  if (o.subject.kind !== "dataset" || o.subject.id !== ref.datasetKey || o.subject.hedera_network !== p.network) return null;
  const facts = new Map<string, unknown>();
  for (const f of o.facts) {
    if (f.state !== "available" || facts.has(f.key)) return null;
    facts.set(f.key, f.value);
  }
  const expected = [...REQUIRED, ...(p.transactionId === null ? [] : [TX_ID, ...(facts.has(TX_TIME) ? [TX_TIME] : [])])];
  if (facts.size !== expected.length || !expected.every((k) => facts.has(k))) return null;
  const [topicId, sequenceNumber, digest, size, timestamp] = REQUIRED.map((k) => facts.get(k));
  if (topicId !== p.topicId || sequenceNumber !== p.sequenceNumber) return null;
  if (typeof digest !== "string" || typeof size !== "number" || typeof timestamp !== "string") return null;
  const id = facts.get(TX_ID);
  const at = facts.get(TX_TIME) ?? null;
  if (p.transactionId !== null && (typeof id !== "string" || id !== normalizeTransactionId(p.transactionId) || (at !== null && typeof at !== "string"))) return null;
  return {
    source: "mirror", status, reasonCode: null,
    observation: {
      network: p.network, topicId: p.topicId, sequenceNumber: p.sequenceNumber, consensusTimestamp: timestamp, messageSha3_512: digest, messageBytes: size,
      transaction: p.transactionId === null ? null : { transactionId: id as string, consensusTimestamp: at as string | null },
    },
  };
}

// The client's resolver, which a caller with a time limit of its own may also tell when that began.
export interface MirrorObserver extends PublicationObservationResolver {
  observe(request: PublicationObservationRequest, signal: AbortSignal, since?: number): Promise<MirrorSourceOutcome>;
}

export function createMirrorObserver(deps: MirrorTransportDeps): MirrorObserver {
  const transport = createMirrorTransport(deps);
  const { scheduler } = deps;

  async function run(scope: Scope, downstream: AbortSignal, within: Budget): Promise<MirrorSourceOutcome | MirrorObservationError> {
    const { ref, publication: p } = scope;
    const session = transport.open({
      network: p.network, topicId: p.topicId, sequenceNumber: p.sequenceNumber,
      transactionId: p.transactionId === null ? null : normalizeTransactionId(p.transactionId),
    }, downstream, within);
    try {
      const out = await resolveHederaPublicationV1(
        // The verifier's own time limit acts through a signal it gives to fetch. The session does not use it: its reads have the
        // same limit on the injected clock.
        { fetch_impl: session.read, timeout_ms: MIRROR_LIMITS.readTimeoutMs, max_response_bytes: MIRROR_LIMITS.responseBytes },
        {
          hedera_network: p.network, entity_kind: p.entityKind, entity_id: p.entityId, transaction_id: p.transactionId, message_id: p.messageId,
          topic_id: p.topicId, sequence_number: p.sequenceNumber,
        },
        { kind: "dataset", id: ref.datasetKey, hedera_network: p.network },
      );
      const fault = session.fault();
      return fault !== null ? new MirrorObservationError(fault) : toOutcome(out, scope) ?? new MirrorObservationError("inconsistent_result");
    } finally {
      // A chunk window that is still being read when the other one has failed.
      session.close();
    }
  }

  // `since` is when the caller's own operation began, on the same clock. The ten seconds then run from there, so that no read
  // starts after the caller's time is over, however late its timer is. It can only shorten the time: a start later than this
  // call counts as this call, and one that is not a clock reading leaves none.
  async function observe(request: PublicationObservationRequest, signal: AbortSignal, since?: number): Promise<MirrorSourceOutcome> {
    if (signal.aborted) throw new MirrorObservationError("cancelled");
    const scope = readScope(request);
    if (scope === null) throw new MirrorObservationError("scope_invalid");
    if ("status" in scope) return scope;
    let startedAt: number;
    try { startedAt = scheduler.now(); } catch { startedAt = Number.NaN; }
    if (since !== undefined) startedAt = typeof since === "number" ? Math.min(since, startedAt) : Number.NaN;
    const within: Budget = { startedAt, budgetMs: LIMITS.deadlineMs };
    // Decides the call without waiting for the verifier, and stops its reads. The reads have the same limit themselves: between
    // two of them nothing here is asked, and a late timer would let the next one start. The caller's own budget, which
    // started earlier, ends it through `signal`.
    const s = await supervise({ scheduler, ...within, signal, run: (downstream) => run(scope, downstream, within), onSettled: () => {} });
    if (s.kind === "cancelled") throw new MirrorObservationError("cancelled");
    if (s.kind === "expired") throw new MirrorObservationError("deadline_exceeded");
    if (s.kind !== "value") throw new MirrorObservationError("verifier_failed");
    const value = s.value as MirrorSourceOutcome | MirrorObservationError;
    if (value instanceof MirrorObservationError) throw value;
    return value;
  }
  return Object.freeze({ observe });
}
