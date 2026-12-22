// @veraanchor/evidence-client. No ambient network, clock, randomness, storage or handles.
export * from "./contracts.ts";
export { datasetKeyError, parseDatasetRef, parseSearchInput, sameDatasetRef, versionIdError } from "./validate.ts";
export { admitNetwork, clientOutcome, isClientReason, reportUnavailable, staleReference } from "./outcomes.ts";
export {
  createPublicationObservationSnapshot, deriveCheckedClaims, normalizeTransactionId, requiredMirrorSkip,
} from "./observation.ts";
export { createCapabilities, DEFAULT_CAPABILITIES } from "./capabilities.ts";
export type {
  ExplorerDetailRequest, ExplorerSearchRequest, ExplorerTransport, ExplorerTransportFailure, ExplorerTransportResponse,
  NativeReport, NativeReportProvider, PublicationObservationRequest, PublicationObservationResolver,
} from "./interfaces.ts";
// Explorer Dataset client: I/O only through the injected transport; receipt time only through the injected clock.
export {
  createExplorerDatasetClient, EXPLORER_GATE_REASONS, NOT_INDEPENDENTLY_CHECKED, projectTitle, RESOLUTION_GAPS,
  RESOLUTION_LIMITATIONS, SEARCH_LIMITATIONS, TITLE_MAX_UNITS,
} from "./explorer.ts";
export type {
  ActiveResolution, Cancelled, ExplorerDatasetClient, ExplorerGateOutcome, ExplorerGateReason, ExplorerGateStatus,
  InvalidInput, Receipt, ResolutionGap, ResolveOutcome, SearchCandidate, SearchOutcome, SearchResults,
} from "./explorer.ts";
export {
  detailUrl, EXPLORER_API_ORIGIN, EXPLORER_MAX_RESPONSE_BYTES, EXPLORER_TIMEOUT_MS, EXPLORER_WEB_ORIGIN, explorerWebUrl,
  searchUrl, TRANSPORT_FAILURES,
} from "./transport.ts";
export type {
  ExplorerHttpRequest, ExplorerHttpResponse, ExplorerHttpTransport, ExplorerHttpTransportFailure, ExplorerOperation,
  TransportFailure, TransportOutcome,
} from "./transport.ts";
export { decodeStrictJson, isStrictJsonText, JSON_MAX_DEPTH } from "./json.ts";
