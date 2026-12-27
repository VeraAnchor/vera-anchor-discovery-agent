// Closed contracts for the public Dataset evidence path.
// Sources: evidence-mcp handoffs 00:84-98, 02:30-107, 03:44-68, 05:46-96.
// Every object is exhaustive. Null is a value, never an omission.

export const NETWORKS = Object.freeze(["testnet", "mainnet"] as const);
export type Network = (typeof NETWORKS)[number];

export const EVIDENCE_TYPE = "dataset";
export type EvidenceType = typeof EVIDENCE_TYPE;

export const SEARCH_LIMIT = Object.freeze({ min: 1, max: 20, default: 10 } as const);
export const QUERY_MAX_UNITS = 128;
export const DATASET_KEY_MAX_UNITS = 256;
export const DATASET_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const RESERVED_DATASET_KEYS = Object.freeze(["metrics"] as const);
export const PROTOTYPE_KEYS = Object.freeze(["__proto__", "constructor", "prototype"] as const);

export interface DatasetRef {
  readonly type: EvidenceType;
  readonly network: Network;
  readonly datasetKey: string;
  readonly datasetVersionId: string;
}

export interface SearchInput {
  readonly type: EvidenceType;
  readonly network: Network;
  readonly q: string;
  readonly limit: number;
}

// ---- Source-specific outcomes (raw SDK layer, preserved as returned) ----

export type SourceId = "explorer" | "mirror";
export type SourceStatus = "resolved" | "not_found" | "unavailable" | "conflict" | "invalid";

export const EXPLORER_REASON_CODES = Object.freeze({
  not_found: Object.freeze(["EXPLORER_NOT_FOUND"] as const),
  conflict: Object.freeze(["EXPLORER_NETWORK_MISMATCH", "PUBLIC_NETWORK_MISMATCH", "PUBLIC_DATASET_KEY_MISMATCH"] as const),
  unavailable: Object.freeze([
    "EXPLORER_HTTP_UNAVAILABLE", "EXPLORER_RESPONSE_TOO_LARGE", "EXPLORER_EMPTY_RESPONSE", "EXPLORER_RESPONSE_INVALID",
    "EXPLORER_REQUEST_UNAVAILABLE", "PUBLIC_DATASET_KEY_UNAVAILABLE", "PUBLIC_DATASET_RESPONSE_INVALID",
  ] as const),
} as const);

export const MIRROR_REASON_CODES = Object.freeze({
  conflict: Object.freeze(["MIRROR_MESSAGE_SCOPE_MISMATCH", "MIRROR_TRANSACTION_FAILED"] as const),
  unavailable: Object.freeze([
    "MIRROR_TRANSPORT_UNAVAILABLE", "MIRROR_RATE_LIMITED", "MIRROR_HTTP_UNAVAILABLE", "MIRROR_RESPONSE_TOO_LARGE",
    "MIRROR_RESPONSE_INVALID", "MIRROR_MESSAGE_NOT_FOUND", "MIRROR_MESSAGE_REASSEMBLY_UNAVAILABLE",
    "MIRROR_MESSAGE_TOO_LARGE", "MIRROR_REFERENCE_INVALID", "MIRROR_TRANSACTION_NOT_FOUND",
  ] as const),
} as const);

// Legacy `invalid` codes are not tabled for v0.5.1 (02:87). Accept only an SDK-shaped code carrying the
// source's own prefix until a qualified release closes the table.
export const INVALID_REASON_PREFIXES = Object.freeze({
  explorer: Object.freeze(["EXPLORER_", "PUBLIC_"] as const),
  mirror: Object.freeze(["MIRROR_"] as const),
} as const);
export const SDK_REASON_CODE_PATTERN = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
export const SDK_REASON_CODE_MAX_UNITS = 64;

export type ExplorerStatus = "resolved" | "not_found" | "unavailable" | "conflict" | "invalid";
export type MirrorStatus = "resolved" | "unavailable" | "conflict" | "invalid";

export type EntityKind = "dataset_version" | "dataset";

export interface PublicationLocator {
  readonly network: Network;
  readonly entityKind: EntityKind;
  readonly entityId: string;
  readonly topicId: string | null;
  readonly sequenceNumber: number | null;
  readonly messageId: string | null;
  readonly transactionId: string | null;
}

export interface ExplorerDatasetObservation {
  readonly ref: DatasetRef;
  readonly datasetId: string;
  readonly version: number;
  readonly datasetFingerprint: string;
  readonly manifestHash: string | null;
  readonly publication: PublicationLocator | null;
}

export type ExplorerSourceOutcome =
  | { readonly source: "explorer"; readonly status: "resolved"; readonly reasonCode: null; readonly observation: ExplorerDatasetObservation }
  | { readonly source: "explorer"; readonly status: Exclude<ExplorerStatus, "resolved">; readonly reasonCode: string; readonly observation: null };

export interface MirrorTransactionObservation {
  readonly transactionId: string;
  readonly consensusTimestamp: string | null;
}

export interface MirrorMessageObservation {
  readonly network: Network;
  readonly topicId: string;
  readonly sequenceNumber: number;
  readonly consensusTimestamp: string;
  readonly messageSha3_512: string;
  readonly messageBytes: number;
  readonly transaction: MirrorTransactionObservation | null;
}

export const MIRROR_SKIP_CODES = Object.freeze([
  "EXPLORER_NOT_RESOLVED", "PUBLICATION_UNAVAILABLE", "DATASET_ONLY_PUBLICATION", "MESSAGE_LOCATOR_UNAVAILABLE",
] as const);
export type MirrorSkipCode = (typeof MIRROR_SKIP_CODES)[number];

export type MirrorSourceOutcome =
  | { readonly source: "mirror"; readonly status: "resolved"; readonly reasonCode: null; readonly observation: MirrorMessageObservation }
  | { readonly source: "mirror"; readonly status: Exclude<MirrorStatus, "resolved">; readonly reasonCode: string; readonly observation: null }
  | { readonly source: "mirror"; readonly status: "not_attempted"; readonly reasonCode: MirrorSkipCode; readonly observation: null };

// ---- Claim-specific publication observation (02:89-107) ----

export const OBSERVATION_MODE = "publication_observation";
export const MESSAGE_BYTES_MAX = 1_048_576;

export const CHECKED_CLAIMS = Object.freeze([
  "explorer_key_network", "explorer_active_version", "explorer_publication_reference",
  "mirror_message_locator", "mirror_message_digest_length_timestamp", "mirror_transaction_success",
] as const);
export type CheckedClaim = (typeof CHECKED_CLAIMS)[number];

export const UNCHECKED_CLAIMS = Object.freeze([
  "dataset_contents", "plaintext", "ownership", "scientific_validity", "message_dataset_binding",
  "transaction_message_binding", "consensus_authenticity", "policy_approval", "dataset_verification",
] as const);
export type UncheckedClaim = (typeof UNCHECKED_CLAIMS)[number];

export const LIMITATIONS = Object.freeze([
  "explorer_claims_only", "mirror_locator_only", "origin_unauthenticated", "freshness_unknown",
  "no_evidence_replay", "no_policy_authority",
] as const);
export type Limitation = (typeof LIMITATIONS)[number];

export interface PublicationObservationSnapshot {
  readonly mode: typeof OBSERVATION_MODE;
  readonly ref: DatasetRef;
  readonly explorer: ExplorerSourceOutcome;
  readonly mirror: MirrorSourceOutcome;
  readonly checkedClaims: readonly CheckedClaim[];
  readonly uncheckedClaims: readonly UncheckedClaim[];
  readonly limitations: readonly Limitation[];
}

// ---- Explorer-only publication observation (03:55-68) ----

export const NOT_INDEPENDENTLY_CHECKED = "not_independently_checked";
export const RESOLUTION_LIMITATIONS = Object.freeze([
  "explorer_claims_only", "active_version_snapshot", "not_historical_resolution", "origin_unauthenticated",
  "freshness_unknown", "no_mirror_observation", "no_policy_authority",
] as const);

// A publication reference bound to the requested version UUID, with a complete message locator.
export interface VersionPublicationLocator extends PublicationLocator {
  readonly entityKind: "dataset_version";
  readonly topicId: string;
  readonly sequenceNumber: number;
  readonly messageId: string;
}

// What Explorer reported for exactly `ref` while that version was active. No receipt time, so equal facts give
// equal values.
export interface DatasetPublicationObservation {
  readonly kind: typeof OBSERVATION_MODE;
  readonly source: "explorer";
  readonly mode: "active_version_snapshot";
  readonly ref: DatasetRef;
  readonly datasetId: string;
  readonly version: number;
  readonly datasetFingerprint: string;
  readonly manifestHash: string | null;
  readonly publication: VersionPublicationLocator;
  readonly check: typeof NOT_INDEPENDENTLY_CHECKED;
  readonly uncheckedClaims: readonly UncheckedClaim[];
  readonly limitations: readonly (typeof RESOLUTION_LIMITATIONS)[number][];
}

// ---- Client-level outcomes (never SDK codes) ----

export const CLIENT_OUTCOME_REASONS = Object.freeze({
  denied: Object.freeze(["network_disabled", "operation_disabled", "public_scope_denied"] as const),
  unsupported: Object.freeze(["operation_unsupported", "mode_unsupported", "report_unavailable"] as const),
  incomplete: Object.freeze(["publication_unavailable", "message_locator_unavailable", "version_publication_unavailable"] as const),
  stale_reference: Object.freeze(["active_version_changed"] as const),
} as const);
export type ClientOutcomeStatus = keyof typeof CLIENT_OUTCOME_REASONS;
export type ClientReasonCode = (typeof CLIENT_OUTCOME_REASONS)[ClientOutcomeStatus][number];

export const MISSING_REQUIREMENTS = Object.freeze([
  "native_observation_report_profile", "qualified_verifier_release", "qualified_network",
] as const);
export type MissingRequirement = (typeof MISSING_REQUIREMENTS)[number];

export interface ClientOutcome {
  readonly kind: "client";
  readonly status: ClientOutcomeStatus;
  readonly reasonCode: ClientReasonCode;
  readonly missing: readonly MissingRequirement[];
}

// ---- Capabilities ----

export const CAPABILITIES_SCHEMA_VERSION = "va.evidence-client.capabilities.v1";
export const CLIENT_NAME = "@veraanchor/evidence-client";
export const CLIENT_VERSION = "0.0.0";
export const OPERATIONS = Object.freeze(["search", "resolve", "observe", "report"] as const);
export type Operation = (typeof OPERATIONS)[number];
// The implemented operations. Each is qualified by itself, for one network at a time.
export const NETWORK_OPERATIONS = Object.freeze(["search", "resolve"] as const);
export type NetworkOperation = (typeof NETWORK_OPERATIONS)[number];

export interface NetworkOperationCapability {
  readonly supported: boolean;
  readonly reasonCode: "not_qualified" | null;
}

// `enabled` is true exactly when at least one operation is supported on this network.
export interface NetworkCapability {
  readonly enabled: boolean;
  readonly reasonCode: "not_qualified" | null;
  readonly operations: { readonly [K in NetworkOperation]: NetworkOperationCapability };
}

// Operations that do not exist on any network.
export interface OperationCapability {
  readonly supported: false;
  readonly reasonCode: "not_implemented";
}

export interface Capabilities {
  readonly schemaVersion: typeof CAPABILITIES_SCHEMA_VERSION;
  readonly client: { readonly name: typeof CLIENT_NAME; readonly version: typeof CLIENT_VERSION };
  readonly verifier: null;
  readonly types: readonly EvidenceType[];
  readonly networks: { readonly testnet: NetworkCapability; readonly mainnet: NetworkCapability };
  readonly operations: { readonly [K in Exclude<Operation, NetworkOperation>]: OperationCapability };
  readonly reports: { readonly supported: false; readonly reasonCode: "report_unavailable"; readonly missing: readonly MissingRequirement[] };
  readonly limits: {
    readonly searchLimitMin: number;
    readonly searchLimitMax: number;
    readonly searchLimitDefault: number;
    readonly queryMaxUnits: number;
    readonly datasetKeyMaxUnits: number;
  };
}

// ---- Validation results ----

export const VALIDATION_CODES = Object.freeze([
  "input_not_object", "input_unreadable", "unknown_field", "missing_field", "wrong_type",
  "network_required", "network_invalid", "type_invalid", "key_invalid", "key_reserved",
  "version_id_invalid", "query_invalid", "query_length", "limit_invalid", "value_invalid", "inconsistent",
] as const);
export type ValidationCode = (typeof VALIDATION_CODES)[number];

export interface ValidationError {
  readonly code: ValidationCode;
  // A field name from the contract, never a caller-supplied key. Null when no contract field applies.
  readonly field: string | null;
}

export type Validated<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ValidationError };
