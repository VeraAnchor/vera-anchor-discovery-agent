// Capabilities. Defaults: no operation qualified on any network, reports unsupported.
// Enabling an operation on a network is an explicit, validated construction choice; reports cannot be enabled in this
// version. One qualified operation says nothing about the other, and one network says nothing about the other.
import type { Capabilities, NetworkCapability, NetworkOperationCapability, Validated, ValidationError } from "./contracts.ts";
import {
  CAPABILITIES_SCHEMA_VERSION, CLIENT_NAME, CLIENT_VERSION, DATASET_KEY_MAX_UNITS, EVIDENCE_TYPE, NETWORK_OPERATIONS, NETWORKS,
  QUERY_MAX_UNITS, SEARCH_LIMIT,
} from "./contracts.ts";
import { deepFreeze, fail, isError, pass, readClosed } from "./internal.ts";

interface Qualified { readonly search: boolean; readonly resolve: boolean }
const NONE: Qualified = Object.freeze({ search: false, resolve: false });

const operation = (on: boolean): NetworkOperationCapability => ({ supported: on, reasonCode: on ? null : "not_qualified" });
const network = (q: Qualified): NetworkCapability => {
  const enabled = q.search || q.resolve;
  return { enabled, reasonCode: enabled ? null : "not_qualified", operations: { search: operation(q.search), resolve: operation(q.resolve) } };
};
const notImplemented = () => ({ supported: false as const, reasonCode: "not_implemented" as const });

function build(testnet: Qualified, mainnet: Qualified): Capabilities {
  return {
    schemaVersion: CAPABILITIES_SCHEMA_VERSION,
    client: { name: CLIENT_NAME, version: CLIENT_VERSION },
    verifier: null,
    types: [EVIDENCE_TYPE],
    networks: { testnet: network(testnet), mainnet: network(mainnet) },
    operations: { observe: notImplemented(), report: notImplemented() },
    reports: { supported: false, reasonCode: "report_unavailable", missing: ["native_observation_report_profile"] },
    limits: {
      searchLimitMin: SEARCH_LIMIT.min, searchLimitMax: SEARCH_LIMIT.max, searchLimitDefault: SEARCH_LIMIT.default,
      queryMaxUnits: QUERY_MAX_UNITS, datasetKeyMaxUnits: DATASET_KEY_MAX_UNITS,
    },
  };
}

export const DEFAULT_CAPABILITIES: Capabilities = deepFreeze(build(NONE, NONE));

// One network's choice: true or false for both operations, or { search?: boolean, resolve?: boolean }.
function readQualified(value: unknown, field: string): Qualified | ValidationError {
  if (typeof value === "boolean") return { search: value, resolve: value };
  if (value === null || typeof value !== "object") return { code: "wrong_type", field };
  const ops = readClosed(value, NETWORK_OPERATIONS, field);
  if (isError(ops)) return ops;
  for (const [k, v] of ops) if (typeof v !== "boolean") return { code: "wrong_type", field: `${field}.${k}` };
  return { search: ops.get("search") === true, resolve: ops.get("resolve") === true };
}

// Options: { networks?: { testnet?: choice, mainnet?: choice } }, a choice as above. Closed, booleans only, no coercion.
// Everything left out is off.
export function createCapabilities(options: unknown): Validated<Capabilities> {
  const top = readClosed(options, ["networks"], null);
  if (isError(top)) return fail(top.code, top.field);
  const chosen = { testnet: NONE, mainnet: NONE };
  if (top.has("networks")) {
    const n = readClosed(top.get("networks"), NETWORKS, "networks");
    if (isError(n)) return fail(n.code, n.field);
    for (const name of NETWORKS) {
      if (!n.has(name)) continue;
      const q = readQualified(n.get(name), `networks.${name}`);
      if ("code" in q) return fail(q.code, q.field);
      chosen[name] = q;
    }
  }
  return pass(build(chosen.testnet, chosen.mainnet));
}
