// Claim-specific publication-observation structures (02:30-107, 03:61-68).
// Shape and cross-source coherence only. No fetch, no hashing, no verifier semantics: facts arrive from
// injected resolvers and are checked for closed shape, exact scope and impossible states.
import type {
  CheckedClaim, DatasetRef, EntityKind, ExplorerDatasetObservation, ExplorerSourceOutcome, MirrorMessageObservation,
  MirrorSkipCode, MirrorSourceOutcome, MirrorTransactionObservation, PublicationLocator, PublicationObservationSnapshot,
  SourceId, ValidationError, Validated,
} from "./contracts.ts";
import {
  EXPLORER_REASON_CODES, INVALID_REASON_PREFIXES, LIMITATIONS, MESSAGE_BYTES_MAX, MIRROR_REASON_CODES, OBSERVATION_MODE, SDK_REASON_CODE_MAX_UNITS, SDK_REASON_CODE_PATTERN, UNCHECKED_CLAIMS, UUID_PATTERN,
} from "./contracts.ts";
import type { Fields } from "./internal.ts";
import { fail, isError, isPositiveSafeInteger, pass, readClosed, readNetwork, requireFields } from "./internal.ts";
import { readDatasetRef, sameDatasetRef } from "./validate.ts";

const TOPIC_PATTERN = /^0\.0\.[1-9][0-9]*$/;
const TOPIC_MAX_UNITS = 64;
const TIMESTAMP_PATTERN = /^[0-9]{1,12}\.[0-9]{1,9}$/;
const HEX512_PATTERN = /^[0-9a-f]{128}$/;
const TRANSACTION_PATTERN = /^(0\.0\.[0-9]+)[@-]([0-9]{1,12})[.-]([0-9]{1,9})$/;
const TRANSACTION_MAX_UNITS = 256;
const NORMALIZED_TRANSACTION_PATTERN = /^0\.0\.[0-9]+@[0-9]{1,12}\.[0-9]{9}$/;
const INT32_MAX = 2_147_483_647;

type E = ValidationError;
const bad = (field: string, code: ValidationError["code"] = "value_invalid"): E => ({ code, field });

function closed(value: unknown, allowed: readonly string[], field: string | null): Fields | E {
  const f = readClosed(value, allowed, field);
  if (isError(f)) return f;
  return requireFields(f, allowed) ?? f;
}

export function normalizeTransactionId(raw: string): string | null {
  if (raw.length > TRANSACTION_MAX_UNITS) return null;
  const m = TRANSACTION_PATTERN.exec(raw);
  if (!m) return null;
  return `${m[1]}@${m[2]}.${(m[3] as string).padStart(9, "0")}`;
}

function isTopic(v: unknown): v is string {
  return typeof v === "string" && v.length <= TOPIC_MAX_UNITS && TOPIC_PATTERN.test(v);
}

function readLocator(value: unknown, ref: DatasetRef, datasetId: string): PublicationLocator | E {
  const f = closed(value, ["network", "entityKind", "entityId", "topicId", "sequenceNumber", "messageId", "transactionId"], "publication");
  if (isError(f)) return f;
  const network = readNetwork(f);
  if (typeof network !== "string") return network;
  if (network !== ref.network) return bad("publication.network", "inconsistent");
  const entityKind = f.get("entityKind");
  if (entityKind !== "dataset_version" && entityKind !== "dataset") return bad("publication.entityKind");
  const entityId = f.get("entityId");
  if (typeof entityId !== "string" || !UUID_PATTERN.test(entityId)) return bad("publication.entityId");
  // Version publication binds the version UUID; Dataset fallback binds the Dataset UUID only (02:50).
  const expected = (entityKind as EntityKind) === "dataset_version" ? ref.datasetVersionId : datasetId;
  if (entityId !== expected) return bad("publication.entityId", "inconsistent");

  const topicId = f.get("topicId");
  const sequenceNumber = f.get("sequenceNumber");
  const messageId = f.get("messageId");
  const transactionId = f.get("transactionId");
  if (transactionId !== null && (typeof transactionId !== "string" || transactionId.length < 1 || transactionId.length > TRANSACTION_MAX_UNITS)) {
    return bad("publication.transactionId");
  }
  if (topicId === null && sequenceNumber === null && messageId === null) {
    if (transactionId === null) return bad("publication", "inconsistent");
  } else {
    if (!isTopic(topicId)) return bad("publication.topicId");
    if (!isPositiveSafeInteger(sequenceNumber)) return bad("publication.sequenceNumber");
    if (messageId !== `${sequenceNumber}@${topicId}`) return bad("publication.messageId", "inconsistent");
  }
  return {
    network, entityKind: entityKind as EntityKind, entityId,
    topicId: topicId as string | null, sequenceNumber: sequenceNumber as number | null,
    messageId: messageId as string | null, transactionId: transactionId as string | null,
  };
}

function readExplorerObservation(value: unknown, ref: DatasetRef): ExplorerDatasetObservation | E {
  const f = closed(value, ["ref", "datasetId", "version", "datasetFingerprint", "manifestHash", "publication"], "explorer.observation");
  if (isError(f)) return f;
  const r = readDatasetRef(f.get("ref"), "explorer.observation.ref");
  if ("code" in r) return r;
  // A different active version is a client stale_reference outside any snapshot (03:57).
  if (!sameDatasetRef(r, ref)) return bad("explorer.observation.ref", "inconsistent");
  const datasetId = f.get("datasetId");
  if (typeof datasetId !== "string" || !UUID_PATTERN.test(datasetId)) return bad("explorer.observation.datasetId");
  const version = f.get("version");
  if (!isPositiveSafeInteger(version) || version > INT32_MAX) return bad("explorer.observation.version");
  const fingerprint = f.get("datasetFingerprint");
  if (typeof fingerprint !== "string" || !HEX512_PATTERN.test(fingerprint)) return bad("explorer.observation.datasetFingerprint");
  const manifestHash = f.get("manifestHash");
  if (manifestHash !== null && (typeof manifestHash !== "string" || !HEX512_PATTERN.test(manifestHash))) {
    return bad("explorer.observation.manifestHash");
  }
  const p = f.get("publication");
  const publication = p === null ? null : readLocator(p, ref, datasetId);
  if (publication !== null && "code" in publication) return publication;
  return { ref: r, datasetId, version, datasetFingerprint: fingerprint, manifestHash: manifestHash as string | null, publication };
}

function negativeReasonAllowed(source: SourceId, status: string, reason: unknown): reason is string {
  if (typeof reason !== "string") return false;
  if (status === "invalid") {
    return reason.length <= SDK_REASON_CODE_MAX_UNITS && SDK_REASON_CODE_PATTERN.test(reason)
      && (INVALID_REASON_PREFIXES[source] as readonly string[]).some((p) => reason.startsWith(p));
  }
  const table: Readonly<Record<string, readonly string[]>> = source === "explorer" ? EXPLORER_REASON_CODES : MIRROR_REASON_CODES;
  return Object.hasOwn(table, status) && (table[status] as readonly string[]).includes(reason);
}

const OUTCOME_FIELDS = Object.freeze(["source", "status", "reasonCode", "observation"]);

// Shared with publication-observation.ts; not exported from the package root.
export function readExplorer(value: unknown, ref: DatasetRef): ExplorerSourceOutcome | E {
  const f = closed(value, OUTCOME_FIELDS, "explorer");
  if (isError(f)) return f;
  if (f.get("source") !== "explorer") return bad("explorer.source");
  const status = f.get("status");
  const reason = f.get("reasonCode");
  const obs = f.get("observation");
  if (status === "resolved") {
    if (reason !== null) return bad("explorer.reasonCode", "inconsistent");
    const o = readExplorerObservation(obs, ref);
    if ("code" in o) return o;
    return { source: "explorer", status, reasonCode: null, observation: o };
  }
  if (status !== "not_found" && status !== "unavailable" && status !== "conflict" && status !== "invalid") return bad("explorer.status");
  if (!negativeReasonAllowed("explorer", status, reason)) return bad("explorer.reasonCode");
  if (obs !== null) return bad("explorer.observation", "inconsistent");
  return { source: "explorer", status, reasonCode: reason, observation: null };
}

// The skip the profile requires for this Explorer outcome, or null when a bound Mirror result is required (02:62-72).
export function requiredMirrorSkip(explorer: ExplorerSourceOutcome): MirrorSkipCode | null {
  if (explorer.status !== "resolved") return "EXPLORER_NOT_RESOLVED";
  const p = explorer.observation.publication;
  if (p === null) return "PUBLICATION_UNAVAILABLE";
  if (p.entityKind === "dataset") return "DATASET_ONLY_PUBLICATION";
  if (p.topicId === null) return "MESSAGE_LOCATOR_UNAVAILABLE";
  return null;
}

function readMirrorTransaction(value: unknown, locator: PublicationLocator): MirrorTransactionObservation | null | E {
  if (value === null) return locator.transactionId === null ? null : bad("mirror.observation.transaction", "inconsistent");
  if (locator.transactionId === null) return bad("mirror.observation.transaction", "inconsistent");
  const f = closed(value, ["transactionId", "consensusTimestamp"], "mirror.observation.transaction");
  if (isError(f)) return f;
  const id = f.get("transactionId");
  if (typeof id !== "string" || !NORMALIZED_TRANSACTION_PATTERN.test(id)) return bad("mirror.observation.transaction.transactionId");
  if (normalizeTransactionId(locator.transactionId) !== id) return bad("mirror.observation.transaction.transactionId", "inconsistent");
  const ts = f.get("consensusTimestamp");
  if (ts !== null && (typeof ts !== "string" || !TIMESTAMP_PATTERN.test(ts))) return bad("mirror.observation.transaction.consensusTimestamp");
  return { transactionId: id, consensusTimestamp: ts as string | null };
}

function readMirrorObservation(value: unknown, locator: PublicationLocator): MirrorMessageObservation | E {
  const f = closed(value, ["network", "topicId", "sequenceNumber", "consensusTimestamp", "messageSha3_512", "messageBytes", "transaction"], "mirror.observation");
  if (isError(f)) return f;
  const network = readNetwork(f);
  if (typeof network !== "string") return network;
  const topicId = f.get("topicId");
  const sequenceNumber = f.get("sequenceNumber");
  if (!isTopic(topicId)) return bad("mirror.observation.topicId");
  if (!isPositiveSafeInteger(sequenceNumber)) return bad("mirror.observation.sequenceNumber");
  // Only the exact Explorer locator on the same network may be observed (05:35).
  if (network !== locator.network || topicId !== locator.topicId || sequenceNumber !== locator.sequenceNumber) {
    return bad("mirror.observation", "inconsistent");
  }
  const ts = f.get("consensusTimestamp");
  if (typeof ts !== "string" || !TIMESTAMP_PATTERN.test(ts)) return bad("mirror.observation.consensusTimestamp");
  const digest = f.get("messageSha3_512");
  if (typeof digest !== "string" || !HEX512_PATTERN.test(digest)) return bad("mirror.observation.messageSha3_512");
  const bytes = f.get("messageBytes");
  if (!isPositiveSafeInteger(bytes) || bytes > MESSAGE_BYTES_MAX) return bad("mirror.observation.messageBytes");
  const tx = readMirrorTransaction(f.get("transaction"), locator);
  if (tx !== null && "code" in tx) return tx;
  return { network, topicId, sequenceNumber, consensusTimestamp: ts, messageSha3_512: digest, messageBytes: bytes, transaction: tx };
}

function readMirror(value: unknown, explorer: ExplorerSourceOutcome): MirrorSourceOutcome | E {
  const f = closed(value, OUTCOME_FIELDS, "mirror");
  if (isError(f)) return f;
  if (f.get("source") !== "mirror") return bad("mirror.source");
  const status = f.get("status");
  const reason = f.get("reasonCode");
  const obs = f.get("observation");
  const skip = requiredMirrorSkip(explorer);
  if (status === "not_attempted") {
    if (skip === null || reason !== skip) return bad("mirror.reasonCode", "inconsistent");
    if (obs !== null) return bad("mirror.observation", "inconsistent");
    return { source: "mirror", status, reasonCode: skip, observation: null };
  }
  if (skip !== null) return bad("mirror.status", "inconsistent");
  const locator = (explorer as Extract<ExplorerSourceOutcome, { status: "resolved" }>).observation.publication as PublicationLocator;
  if (status === "resolved") {
    if (reason !== null) return bad("mirror.reasonCode", "inconsistent");
    const o = readMirrorObservation(obs, locator);
    if ("code" in o) return o;
    return { source: "mirror", status, reasonCode: null, observation: o };
  }
  if (status !== "unavailable" && status !== "conflict" && status !== "invalid") return bad("mirror.status");
  if (!negativeReasonAllowed("mirror", status, reason)) return bad("mirror.reasonCode");
  if (obs !== null) return bad("mirror.observation", "inconsistent");
  return { source: "mirror", status, reasonCode: reason, observation: null };
}

// Derived in table order (02:95-101). Never caller-authored.
export function deriveCheckedClaims(explorer: ExplorerSourceOutcome, mirror: MirrorSourceOutcome): CheckedClaim[] {
  const out: CheckedClaim[] = [];
  if (explorer.status === "resolved") {
    out.push("explorer_key_network", "explorer_active_version");
    if (explorer.observation.publication !== null) out.push("explorer_publication_reference");
  }
  if (mirror.status === "resolved") {
    out.push("mirror_message_locator", "mirror_message_digest_length_timestamp");
    if (mirror.observation.transaction !== null) out.push("mirror_transaction_success");
  }
  return out;
}

export function createPublicationObservationSnapshot(input: unknown): Validated<PublicationObservationSnapshot> {
  const f = closed(input, ["ref", "explorer", "mirror"], null);
  if (isError(f)) return fail(f.code, f.field);
  const ref = readDatasetRef(f.get("ref"), "ref");
  if ("code" in ref) return fail(ref.code, ref.field);
  const explorer = readExplorer(f.get("explorer"), ref);
  if ("code" in explorer) return fail(explorer.code, explorer.field);
  const mirror = readMirror(f.get("mirror"), explorer);
  if ("code" in mirror) return fail(mirror.code, mirror.field);
  return pass({
    mode: OBSERVATION_MODE, ref, explorer, mirror,
    checkedClaims: deriveCheckedClaims(explorer, mirror),
    uncheckedClaims: [...UNCHECKED_CLAIMS],
    limitations: [...LIMITATIONS],
  });
}
