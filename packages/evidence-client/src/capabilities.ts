// Capabilities. Defaults: every network disabled, every operation unsupported, reports unsupported.
// Enabling a network is an explicit, validated construction choice; reports cannot be enabled in this version.
import type { Capabilities, NetworkCapability, Validated } from "./contracts.ts";
import {
  CAPABILITIES_SCHEMA_VERSION, CLIENT_NAME, CLIENT_VERSION, DATASET_KEY_MAX_UNITS, EVIDENCE_TYPE, QUERY_MAX_UNITS, SEARCH_LIMIT,
} from "./contracts.ts";
import { deepFreeze, fail, isError, pass, readClosed } from "./internal.ts";

const disabled = (): NetworkCapability => ({ enabled: false, reasonCode: "not_qualified" });
const enabled = (): NetworkCapability => ({ enabled: true, reasonCode: null });
// Search and resolve exist but have no qualified network; observe and report do not exist.
const notQualified = () => ({ supported: false as const, reasonCode: "not_qualified" as const });
const notImplemented = () => ({ supported: false as const, reasonCode: "not_implemented" as const });

function build(testnet: boolean, mainnet: boolean): Capabilities {
  return {
    schemaVersion: CAPABILITIES_SCHEMA_VERSION,
    client: { name: CLIENT_NAME, version: CLIENT_VERSION },
    verifier: null,
    types: [EVIDENCE_TYPE],
    networks: { testnet: testnet ? enabled() : disabled(), mainnet: mainnet ? enabled() : disabled() },
    operations: { search: notQualified(), resolve: notQualified(), observe: notImplemented(), report: notImplemented() },
    reports: { supported: false, reasonCode: "report_unavailable", missing: ["native_observation_report_profile"] },
    limits: {
      searchLimitMin: SEARCH_LIMIT.min, searchLimitMax: SEARCH_LIMIT.max, searchLimitDefault: SEARCH_LIMIT.default,
      queryMaxUnits: QUERY_MAX_UNITS, datasetKeyMaxUnits: DATASET_KEY_MAX_UNITS,
    },
  };
}

export const DEFAULT_CAPABILITIES: Capabilities = deepFreeze(build(false, false));

// Options: { networks?: { testnet?: boolean, mainnet?: boolean } }. Closed, booleans only, no coercion.
export function createCapabilities(options: unknown): Validated<Capabilities> {
  const top = readClosed(options, ["networks"], null);
  if (isError(top)) return fail(top.code, top.field);
  let testnet = false;
  let mainnet = false;
  if (top.has("networks")) {
    const n = readClosed(top.get("networks"), ["testnet", "mainnet"], "networks");
    if (isError(n)) return fail(n.code, n.field);
    for (const [k, v] of n) {
      if (typeof v !== "boolean") return fail("wrong_type", `networks.${k}`);
    }
    testnet = n.get("testnet") === true;
    mainnet = n.get("mainnet") === true;
  }
  return pass(build(testnet, mainnet));
}
