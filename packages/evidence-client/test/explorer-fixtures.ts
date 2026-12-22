// Synthetic Explorer fixtures (03:70-84) and an injected fake transport. Offline only; no real identities.
import { createExplorerDatasetClient } from "../src/index.ts";
import type { ExplorerDatasetClient, ExplorerHttpRequest } from "../src/index.ts";
import { D, V } from "./fixtures.ts";

export const T = "2026-12-21T00:00:00.000Z";

export const common = (network = "testnet") => ({
  hedera_network: network, dataset_key: "demo", dataset_id: D, dataset_version_id: V, visibility: "public", display_name: null as unknown,
});
export const row = (network = "testnet"): Record<string, unknown> => ({
  ...common(network), active_version: 1, is_disabled: false, deleted_at: null, owner_user_id: "LEAK_OWNER", matrix_path: "LEAK_PATH",
});
export const page = (items: unknown[] = [row()], network = "testnet"): Record<string, unknown> => ({
  network, items, count: items.length, nextCursor: null,
});
export const current = (network = "testnet"): Record<string, unknown> => ({
  ...common(network), version: 1, dataset_fingerprint: "a".repeat(128), manifest_hash: null, metadata_schema: { marker: "LEAK_SCHEMA" },
  publication_version_visibility: "public", publication_version_topic_id: "0.0.123", publication_version_sequence_number: "7",
  publication_version_message_id: "7@0.0.123", publication_version_transaction_id: null,
  publication_dataset_visibility: "public", publication_dataset_topic_id: "0.0.124", publication_dataset_sequence_number: "8",
  publication_dataset_message_id: "8@0.0.124", publication_dataset_transaction_id: null,
});
export const eligible = (network = "testnet"): Record<string, unknown> => ({ ...current(network), is_disabled: false });

export const nullGroup = (prefix: "version" | "dataset") => ({
  [`publication_${prefix}_topic_id`]: null, [`publication_${prefix}_sequence_number`]: null,
  [`publication_${prefix}_message_id`]: null, [`publication_${prefix}_transaction_id`]: null,
});

export interface Reply {
  status?: number;
  headers?: [string, string][];
  body?: Uint8Array | string | unknown;
  finalUrl?: string;
  redirected?: boolean;
}

export const jsonHeaders = (network = "testnet"): [string, string][] => [
  ["content-type", "application/json; charset=utf-8"], ["x-hedera-network", network], ["age", "0"],
  ["cache-control", "public, max-age=60"], ["set-cookie", "LEAK_COOKIE=1"], ["link", "</v1/datasets?cursor=LEAK_LINK>; rel=next"],
];

const enc = new TextEncoder();

// Builds the exact response object a trusted transport would return for the given request.
export function respond(req: ExplorerHttpRequest, reply: Reply = {}) {
  const b = reply.body;
  const body = b instanceof Uint8Array ? b : enc.encode(typeof b === "string" ? b : JSON.stringify(b ?? {}));
  return {
    kind: "response", status: reply.status ?? 200, headers: reply.headers ?? jsonHeaders(req.network), body,
    finalUrl: reply.finalUrl ?? req.url, redirected: reply.redirected ?? false,
  };
}

export interface Harness {
  client: ExplorerDatasetClient;
  calls: { request: ExplorerHttpRequest; signal: AbortSignal }[];
  clockCalls: number;
}

type Impl = (req: ExplorerHttpRequest, signal: AbortSignal) => unknown;

export function harness(impl: Impl | Reply = {}, networks: Record<string, boolean> = { testnet: true, mainnet: true }): Harness {
  const h: Harness = { client: undefined as unknown as ExplorerDatasetClient, calls: [], clockCalls: 0 };
  const run: Impl = typeof impl === "function" ? impl : (req) => respond(req, impl);
  const r = createExplorerDatasetClient({
    transport: { send: async (request: ExplorerHttpRequest, signal: AbortSignal) => { h.calls.push({ request, signal }); return run(request, signal); } },
    clock: { now: () => { h.clockCalls++; return T; } },
    networks,
  });
  if (!r.ok) throw new Error("fixture client invalid");
  h.client = r.value;
  return h;
}

export const ref = (over: Record<string, unknown> = {}) => ({ type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V, ...over });
export const searchInput = (over: Record<string, unknown> = {}) => ({ type: "dataset", network: "testnet", q: " demo ", ...over });

export function assertNoLeak(value: unknown): void {
  const s = JSON.stringify(value);
  if (/LEAK_/.test(s)) throw new Error("forbidden marker leaked");
}
