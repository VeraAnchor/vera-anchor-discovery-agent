// Publication groups on Explorer active detail (03:65-68, 02:50-52). Both groups are validated even when one wins.
// Selection is version first, then Dataset, never mixing columns. A Dataset fallback stays Dataset-scoped.
import type { Network, PublicationLocator } from "./contracts.ts";
import { decimalInteger, NumberToken } from "./json.ts";

const TOPIC = /^0\.0\.[1-9][0-9]*$/;
const TOPIC_MAX_UNITS = 64;
const MESSAGE_MAX_UNITS = 256;
const MESSAGE_SEQ_TOPIC = /^([1-9][0-9]*)@(0\.0\.[1-9][0-9]*)$/;
const MESSAGE_TOPIC_SEQ = /^(0\.0\.[1-9][0-9]*)@([1-9][0-9]*)$/;
const TRANSACTION = /^0\.0\.[0-9]+[@-][0-9]{1,12}[.-][0-9]{1,9}$/;
const TRANSACTION_MAX_UNITS = 256;

export const PUBLICATION_GROUPS = Object.freeze({
  dataset_version: "publication_version_",
  dataset: "publication_dataset_",
} as const);
const SLOTS = Object.freeze(["visibility", "topic_id", "sequence_number", "message_id", "transaction_id"] as const);

export interface PublicationGroup {
  readonly visibility: string | null;
  readonly topicId: string | null;
  readonly sequenceNumber: number | null;
  readonly messageId: string | null;
  readonly transactionId: string | null;
}

// "invalid": malformed or contradictory group. "nonpublic": well-formed but not public where public is required.
export type GroupResult = PublicationGroup | "invalid" | "nonpublic";

function isTopic(v: unknown): v is string {
  return typeof v === "string" && v.length <= TOPIC_MAX_UNITS && TOPIC.test(v);
}

function readSequence(v: unknown): number | null | "invalid" {
  if (v === null) return null;
  // A JSON number token and a JSON string share one grammar, judged on the text before conversion.
  const text = v instanceof NumberToken ? v.source : v;
  const n = typeof text === "string" ? decimalInteger(text, Number.MAX_SAFE_INTEGER) : null;
  return n !== null && n >= 1 ? n : "invalid";
}

function parseMessage(v: string): { topic: string; sequence: number } | null {
  if (v.length > MESSAGE_MAX_UNITS) return null;
  const a = MESSAGE_SEQ_TOPIC.exec(v);
  const b = a === null ? MESSAGE_TOPIC_SEQ.exec(v) : null;
  const topic = a !== null ? a[2] : b?.[1];
  const seq = a !== null ? a[1] : b?.[2];
  if (topic === undefined || seq === undefined || !isTopic(topic)) return null;
  const n = readSequence(seq);
  return typeof n === "number" ? { topic, sequence: n } : null;
}

// Reads one group from a parsed detail row. Every slot key must be present; values may be null.
export function readPublicationGroup(row: object, kind: keyof typeof PUBLICATION_GROUPS): GroupResult {
  const prefix = PUBLICATION_GROUPS[kind];
  const raw: Record<string, unknown> = {};
  for (const slot of SLOTS) {
    const d = Object.getOwnPropertyDescriptor(row, prefix + slot);
    if (d === undefined || !("value" in d)) return "invalid";
    raw[slot] = d.value;
  }
  const visibility = raw.visibility;
  if (visibility !== null && typeof visibility !== "string") return "invalid";

  let topicId: string | null = null;
  if (raw.topic_id !== null) {
    if (!isTopic(raw.topic_id)) return "invalid";
    topicId = raw.topic_id;
  }
  const seq = readSequence(raw.sequence_number);
  if (seq === "invalid") return "invalid";
  let sequenceNumber = seq;
  if ((topicId === null) !== (sequenceNumber === null)) return "invalid";

  let messageId: string | null = null;
  if (raw.message_id !== null) {
    if (typeof raw.message_id !== "string") return "invalid";
    const m = parseMessage(raw.message_id);
    if (m === null) return "invalid";
    if (topicId === null) {
      topicId = m.topic;
      sequenceNumber = m.sequence;
    } else if (m.topic !== topicId || m.sequence !== sequenceNumber) {
      return "invalid";
    }
  }
  if (topicId !== null) messageId = `${sequenceNumber}@${topicId}`;

  const tx = raw.transaction_id;
  if (tx !== null && (typeof tx !== "string" || tx.length > TRANSACTION_MAX_UNITS || !TRANSACTION.test(tx))) return "invalid";

  const empty = topicId === null && tx === null;
  if (kind === "dataset") {
    if (visibility !== "public") return visibility === null ? "invalid" : "nonpublic";
  } else if (visibility === null) {
    if (!empty) return "invalid";
  } else if (visibility !== "public") {
    return "nonpublic";
  }
  return { visibility, topicId, sequenceNumber, messageId, transactionId: tx as string | null };
}

export function isEmptyGroup(g: PublicationGroup): boolean {
  return g.topicId === null && g.transactionId === null;
}

// First nonempty group wins, version before Dataset. Null when both are empty.
export function selectPublication(
  network: Network, versionGroup: PublicationGroup, datasetGroup: PublicationGroup, datasetVersionId: string, datasetId: string,
): PublicationLocator | null {
  const pick = !isEmptyGroup(versionGroup)
    ? { kind: "dataset_version" as const, id: datasetVersionId, g: versionGroup }
    : !isEmptyGroup(datasetGroup) ? { kind: "dataset" as const, id: datasetId, g: datasetGroup } : null;
  if (pick === null) return null;
  return {
    network, entityKind: pick.kind, entityId: pick.id,
    topicId: pick.g.topicId, sequenceNumber: pick.g.sequenceNumber, messageId: pick.g.messageId, transactionId: pick.g.transactionId,
  };
}
