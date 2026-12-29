// Future injected interfaces. Types only: nothing here is implemented, constructed or called in this version.
// Implementations are supplied by a trusted host at construction, never by a caller through tool arguments.
import type {
  DatasetRef, MirrorSourceOutcome, Network, PublicationLocator, PublicationObservationSnapshot, ClientOutcome,
} from "./contracts.ts";

// Explorer transport. The client builds the exact request; the transport performs one bounded GET to the fixed
// origin and returns raw bytes for client-side gating (03:47-59). No caller URL, headers or credentials.
export interface ExplorerSearchRequest {
  readonly kind: "search";
  readonly network: Network;
  readonly q: string;
  readonly limit: number;
}

export interface ExplorerDetailRequest {
  readonly kind: "detail";
  readonly network: Network;
  readonly datasetKey: string;
}

export type ExplorerTransportFailure =
  | "timeout" | "cancelled" | "too_large" | "redirect_denied" | "origin_denied" | "address_denied" | "tls_failed"
  | "connection_failed" | "rate_limited";

export type ExplorerTransportResponse =
  | {
    readonly kind: "response";
    readonly httpStatus: number;
    readonly contentType: string | null;
    readonly networkHeader: string | null;
    readonly body: Uint8Array;
  }
  | { readonly kind: "failure"; readonly failure: ExplorerTransportFailure };

export interface ExplorerTransport {
  send(request: ExplorerSearchRequest | ExplorerDetailRequest, signal: AbortSignal): Promise<ExplorerTransportResponse>;
}

// Publication-observation resolver. Wraps a qualified verifier release's Mirror resolver for exactly one locator
// on the locator's network. Returns the SDK outcome as-is; the client re-validates it into a snapshot.
export interface PublicationObservationRequest {
  readonly ref: DatasetRef;
  readonly publication: PublicationLocator;
}

export interface PublicationObservationResolver {
  observe(request: PublicationObservationRequest, signal: AbortSignal): Promise<MirrorSourceOutcome>;
}

// Native report provider. Only a qualified SDK profile may produce a report; no client substitute or wrapper
// digest. Until one exists the client answers report requests with reportUnavailable().
export interface NativeReport {
  readonly schemaVersion: string;
  readonly reportSha3_512: string;
  readonly canonicalUtf8: Uint8Array;
}

export interface NativeReportProvider {
  readonly profile: string;
  build(snapshot: PublicationObservationSnapshot): NativeReport | ClientOutcome;
}
