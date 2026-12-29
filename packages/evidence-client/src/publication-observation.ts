// Explorer-only Dataset publication observation. Pure: no transport, receipt time or wire field names.
// It restates what Explorer reported for exactly the requested version. It checks nothing and is not a report.
import type {
  ClientOutcome, DatasetPublicationObservation, ExplorerSourceOutcome, Validated,
} from "./contracts.ts";
import { NOT_INDEPENDENTLY_CHECKED, OBSERVATION_MODE, RESOLUTION_LIMITATIONS, UNCHECKED_CLAIMS } from "./contracts.ts";
import { fail, isError, pass, readClosed, requireFields } from "./internal.ts";
import { normalizeTransactionId, readExplorer, requiredMirrorSkip } from "./observation.ts";
import { clientOutcome } from "./outcomes.ts";
import { readDatasetRef } from "./validate.ts";

const FIELDS = Object.freeze(["ref", "explorer"]);

const INCOMPLETE_BY_SKIP = Object.freeze({
  PUBLICATION_UNAVAILABLE: "publication_unavailable",
  DATASET_ONLY_PUBLICATION: "version_publication_unavailable",
  MESSAGE_LOCATOR_UNAVAILABLE: "message_locator_unavailable",
} as const);
export type IncompletePublicationReason = (typeof INCOMPLETE_BY_SKIP)[keyof typeof INCOMPLETE_BY_SKIP];

// Why a resolved Explorer outcome has no message locator bound to the requested version, or null when it has one.
export function incompletePublicationReason(explorer: ExplorerSourceOutcome): IncompletePublicationReason | null {
  const skip = requiredMirrorSkip(explorer);
  return skip === null || skip === "EXPLORER_NOT_RESOLVED" ? null : INCOMPLETE_BY_SKIP[skip];
}

// Input: { ref, explorer }. ref is what the caller requested; explorer is a resolved Explorer source outcome.
// A different network, key or version is rejected as inconsistent, never adopted. A well-formed outcome without a
// message locator for the requested version yields the existing incomplete outcome and no facts.
export function createPublicationObservation(input: unknown): Validated<DatasetPublicationObservation | ClientOutcome> {
  const f = readClosed(input, FIELDS, null);
  if (isError(f)) return fail(f.code, f.field);
  const missing = requireFields(f, FIELDS);
  if (missing) return fail(missing.code, missing.field);
  const ref = readDatasetRef(f.get("ref"), "ref");
  if ("code" in ref) return fail(ref.code, ref.field);
  const explorer = readExplorer(f.get("explorer"), ref);
  if ("code" in explorer) return fail(explorer.code, explorer.field);
  if (explorer.status !== "resolved") return fail("inconsistent", "explorer.status");

  const { datasetId, version, datasetFingerprint, manifestHash, publication: p } = explorer.observation;
  if (p !== null && p.transactionId !== null && normalizeTransactionId(p.transactionId) === null) {
    return fail("value_invalid", "publication.transactionId");
  }
  const incomplete = incompletePublicationReason(explorer);
  if (incomplete !== null) return pass(clientOutcome("incomplete", incomplete));
  if (p === null || p.entityKind !== "dataset_version" || p.topicId === null || p.sequenceNumber === null || p.messageId === null) {
    return fail("inconsistent", "publication");
  }
  return pass({
    kind: OBSERVATION_MODE,
    source: "explorer" as const,
    mode: "active_version_snapshot" as const,
    ref,
    datasetId, version, datasetFingerprint, manifestHash,
    publication: {
      network: p.network, entityKind: p.entityKind, entityId: p.entityId, topicId: p.topicId,
      sequenceNumber: p.sequenceNumber, messageId: p.messageId, transactionId: p.transactionId,
    },
    check: NOT_INDEPENDENTLY_CHECKED,
    uncheckedClaims: [...UNCHECKED_CLAIMS],
    limitations: [...RESOLUTION_LIMITATIONS],
  });
}
