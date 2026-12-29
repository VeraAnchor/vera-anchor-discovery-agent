// Test-only child for sdkServerPipe.test.ts: the whole composition (core, stdio transport, SDK adapter, the SDK's
// serveStdio) on this process's own pipes. Synthetic: the Evidence Client runs over a canned local reply that only
// counts sends. No network, no file access. Diagnostics go to stderr as fixed words. This is not the executable: it
// registers no signal handler and applies no startup policy.
//
// argv[2]: "release" (production flags) or "sim" (testnet qualification simulated through createGatedCore).
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as C from "../../../evidence-client/src/index.ts";
import { createSdkServing } from "../../src/sdkServer.ts";
import { createStdioTransport } from "../../src/stdio.ts";
import { createCore, createGatedCore, QUALIFIED } from "../../src/tools.ts";
import type { EvidenceClientPort } from "../../src/tools.ts";

const log = (line: string): void => { process.stderr.write(`${line}\n`); };
// Anything a dependency prints would show up as a CONSOLE line on stderr, never on stdout.
for (const k of ["log", "info", "warn", "error", "debug"] as const) console[k] = (): void => { log(`CONSOLE ${k}`); };

const sim = process.argv[2] === "sim";
const D = "0d000000-0000-4000-8000-00000000000d";
const V = "1a111111-2222-4333-8444-55555555555f";
const page = (network: string) => ({
  network, count: 1, nextCursor: null,
  items: [{
    hedera_network: network, dataset_key: "demo", dataset_id: D, dataset_version_id: V, visibility: "public",
    display_name: "Synthetic", active_version: 1, is_disabled: false, deleted_at: null, owner_user_id: "LEAK_OWNER",
  }],
});
const detail = (network: string) => ({
  hedera_network: network, dataset_key: "demo", dataset_id: D, dataset_version_id: V, visibility: "public", display_name: null,
  version: 1, dataset_fingerprint: "a".repeat(128), manifest_hash: null, is_disabled: false,
  publication_version_visibility: "public", publication_version_topic_id: "0.0.123", publication_version_sequence_number: "7",
  publication_version_message_id: "7@0.0.123", publication_version_transaction_id: null,
  publication_dataset_visibility: "public", publication_dataset_topic_id: "0.0.124", publication_dataset_sequence_number: "8",
  publication_dataset_message_id: "8@0.0.124", publication_dataset_transaction_id: null,
});

let sends = 0;
const built = C.createExplorerDatasetClient({
  transport: {
    send: async (req: C.ExplorerHttpRequest) => {
      sends++;
      return {
        kind: "response", status: 200, body: new TextEncoder().encode(JSON.stringify(req.url.includes("q=") ? page(req.network) : detail(req.network))),
        finalUrl: req.url, redirected: false, headers: [["content-type", "application/json"], ["x-hedera-network", req.network]],
      };
    },
  },
  clock: { now: () => "2026-12-21T00:00:00.000Z" },
  networks: sim ? { testnet: true } : QUALIFIED,
});
if (!built.ok) throw new Error("fixture client");

const scheduler = {
  now: (): number => performance.now(),
  set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clear: (timer: unknown): void => { clearTimeout(timer as NodeJS.Timeout); },
};
const identity = { name: "vera-evidence-mcp", version: "0.0.0" };
const deps = {
  client: built.value as EvidenceClientPort, parseSearchInput: C.parseSearchInput, parseDatasetRef: C.parseDatasetRef, identity, scheduler,
};
const made = sim
  ? createGatedCore(deps, { testnet: { search: true, resolve: true }, mainnet: { search: false, resolve: false } })
  : createCore(deps);
if (!made.ok) throw new Error("fixture core");

const inner = createStdioTransport({
  source: process.stdin, sink: process.stdout, isStrictJsonText: C.isStrictJsonText, scheduler,
  diagnostic: (code) => { log(`VA ${code}`); },
});
const serving = createSdkServing(made.core, inner, identity, {
  onEnd: (reason) => {
    const s = serving.adapter.stats();
    log(`END ${reason} sends=${String(sends)} live=${String(s.live)} overloaded=${String(s.overloaded)}`);
    process.exitCode = reason === "input_end" ? 0 : 3;
    // No exit call. Any ending but end of input leaves stdin open, and an open stdin pipe keeps the process alive.
    if (reason !== "input_end") process.stdin.destroy();
  },
});
// The SDK entry starts the transport itself.
serveStdio(serving.factory, { transport: serving.adapter.transport, onerror: (e) => { log(`SDK ${e.message}`); } });
