// Runtime validation of caller inputs. Exact, case-sensitive, no coercion, no trimming of identity.
import type { DatasetRef, Network, SearchInput, ValidationError, Validated } from "./contracts.ts";
import {
  DATASET_KEY_PATTERN, EVIDENCE_TYPE, PROTOTYPE_KEYS, QUERY_MAX_UNITS, RESERVED_DATASET_KEYS, SEARCH_LIMIT, UUID_PATTERN,
} from "./contracts.ts";
import { fail, hasHostileControl, isError, isWellFormedUtf16, pass, readClosed, readNetwork, requireFields } from "./internal.ts";

const REF_FIELDS = Object.freeze(["type", "network", "datasetKey", "datasetVersionId"]);
const SEARCH_FIELDS = Object.freeze(["type", "network", "q", "limit"]);
const SEARCH_REQUIRED = Object.freeze(["type", "network", "q"]);

export function datasetKeyError(value: unknown, field = "datasetKey"): ValidationError | null {
  if (typeof value !== "string") return { code: "wrong_type", field };
  if ((PROTOTYPE_KEYS as readonly string[]).includes(value)) return { code: "key_reserved", field };
  if ((RESERVED_DATASET_KEYS as readonly string[]).includes(value)) return { code: "key_reserved", field };
  if (!DATASET_KEY_PATTERN.test(value) || value.includes("..")) return { code: "key_invalid", field };
  return null;
}

export function versionIdError(value: unknown, field = "datasetVersionId"): ValidationError | null {
  if (typeof value !== "string") return { code: "wrong_type", field };
  if (!UUID_PATTERN.test(value)) return { code: "version_id_invalid", field };
  return null;
}

function typeError(fields: ReadonlyMap<string, unknown>): ValidationError | null {
  return fields.get("type") === EVIDENCE_TYPE ? null : { code: "type_invalid", field: "type" };
}

// Field order of checks is fixed so that the first reported error is stable for a given input.
export function readDatasetRef(input: unknown, field: string | null = null): DatasetRef | ValidationError {
  const fields = readClosed(input, REF_FIELDS, field);
  if (isError(fields)) return fields;
  const network = readNetwork(fields);
  if (typeof network !== "string") return network;
  const missing = requireFields(fields, REF_FIELDS);
  if (missing) return missing;
  const t = typeError(fields);
  if (t) return t;
  const datasetKey = fields.get("datasetKey");
  const k = datasetKeyError(datasetKey);
  if (k) return k;
  const datasetVersionId = fields.get("datasetVersionId");
  const v = versionIdError(datasetVersionId);
  if (v) return v;
  return { type: EVIDENCE_TYPE, network, datasetKey: datasetKey as string, datasetVersionId: datasetVersionId as string };
}

export function parseDatasetRef(input: unknown): Validated<DatasetRef> {
  const r = readDatasetRef(input);
  return "code" in r ? fail(r.code, r.field) : pass(r);
}

export function parseSearchInput(input: unknown): Validated<SearchInput> {
  const fields = readClosed(input, SEARCH_FIELDS, null);
  if (isError(fields)) return fail(fields.code, fields.field);
  const network = readNetwork(fields);
  if (typeof network !== "string") return fail(network.code, network.field);
  const missing = requireFields(fields, SEARCH_REQUIRED);
  if (missing) return fail(missing.code, missing.field);
  const t = typeError(fields);
  if (t) return fail(t.code, t.field);

  const raw = fields.get("q");
  if (typeof raw !== "string") return fail("wrong_type", "q");
  // Hostile-content checks run on the raw value, before trimming (03:45).
  if (!isWellFormedUtf16(raw) || hasHostileControl(raw)) return fail("query_invalid", "q");
  const q = raw.trim();
  if (q.length < 1 || q.length > QUERY_MAX_UNITS) return fail("query_length", "q");

  let limit: number = SEARCH_LIMIT.default;
  if (fields.has("limit")) {
    const l = fields.get("limit");
    if (typeof l !== "number") return fail("wrong_type", "limit");
    if (!Number.isInteger(l) || l < SEARCH_LIMIT.min || l > SEARCH_LIMIT.max) return fail("limit_invalid", "limit");
    limit = l;
  }
  return pass({ type: EVIDENCE_TYPE, network: network as Network, q, limit });
}

export function sameDatasetRef(a: DatasetRef, b: DatasetRef): boolean {
  return a.type === b.type && a.network === b.network && a.datasetKey === b.datasetKey && a.datasetVersionId === b.datasetVersionId;
}
