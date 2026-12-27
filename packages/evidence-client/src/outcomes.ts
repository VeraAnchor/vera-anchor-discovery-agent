// Client-level outcomes. These are client gates, never SDK results, and carry no evidence facts.
import type {
  Capabilities, ClientOutcome, ClientOutcomeStatus, ClientReasonCode, MissingRequirement, Network, NetworkOperation,
} from "./contracts.ts";
import { CLIENT_OUTCOME_REASONS, MISSING_REQUIREMENTS, NETWORK_OPERATIONS, NETWORKS } from "./contracts.ts";
import { deepFreeze } from "./internal.ts";

export function isClientReason(status: ClientOutcomeStatus, reasonCode: string): reasonCode is ClientReasonCode {
  return (CLIENT_OUTCOME_REASONS[status] as readonly string[]).includes(reasonCode);
}

// Throws TypeError with a fixed message on a pairing outside the closed table (programming error, not caller data).
export function clientOutcome(
  status: ClientOutcomeStatus,
  reasonCode: ClientReasonCode,
  missing: readonly MissingRequirement[] = [],
): ClientOutcome {
  if (!Object.hasOwn(CLIENT_OUTCOME_REASONS, status) || !isClientReason(status, reasonCode)) {
    throw new TypeError("evidence-client: invalid client outcome");
  }
  const seen = new Set<string>();
  for (const m of missing) {
    if (!(MISSING_REQUIREMENTS as readonly string[]).includes(m) || seen.has(m)) {
      throw new TypeError("evidence-client: invalid missing requirement");
    }
    seen.add(m);
  }
  if (missing.length > 0 && status !== "unsupported") throw new TypeError("evidence-client: invalid client outcome");
  return deepFreeze({ kind: "client" as const, status, reasonCode, missing: [...missing] });
}

export function reportUnavailable(): ClientOutcome {
  return clientOutcome("unsupported", "report_unavailable", ["native_observation_report_profile"]);
}

export function staleReference(): ClientOutcome {
  return clientOutcome("stale_reference", "active_version_changed");
}

// Null when the network is enabled; a denied outcome otherwise. Fails closed on any unknown network value.
export function admitNetwork(capabilities: Capabilities, network: unknown): ClientOutcome | null {
  if (typeof network !== "string" || !(NETWORKS as readonly string[]).includes(network)) {
    return clientOutcome("denied", "network_disabled");
  }
  const entry = capabilities.networks[network as Network];
  return entry.enabled === true ? null : clientOutcome("denied", "network_disabled");
}

// Null when this one operation is qualified on this network. The network comes first, then the operation.
export function admitOperation(capabilities: Capabilities, network: unknown, operation: unknown): ClientOutcome | null {
  const denied = admitNetwork(capabilities, network);
  if (denied) return denied;
  const on = typeof operation === "string" && (NETWORK_OPERATIONS as readonly string[]).includes(operation)
    && capabilities.networks[network as Network].operations[operation as NetworkOperation].supported === true;
  return on ? null : clientOutcome("denied", "operation_disabled");
}
