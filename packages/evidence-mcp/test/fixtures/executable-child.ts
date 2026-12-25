// Test-only preload for executable.test.ts. src/cli.ts runs unmodified; the module it loads at start-up is replaced by
// this one, whose start() serves a core with testnet qualification simulated through createGatedCore, over local reads
// that do what SIM_MODE says. This reaches what the release flags never do: work that is outstanding at a shutdown,
// faults, and a load that fails or hangs. No network, no file access. Load source-client.ts before it.
import { registerHooks } from "node:module";
import * as C from "../../../evidence-client/src/index.ts";
import type { Lifecycle } from "../../src/lifecycle.ts";
import { serve, SERVER_IDENTITY } from "../../src/serve.ts";
import type { ServeHost } from "../../src/serve.ts";
import { createGatedCore } from "../../src/tools.ts";

const mode = process.env.SIM_MODE;
const log = (line: string): void => { process.stderr.write(`${line}\n`); };

const TARGETS: Record<string, string> = {
  missing: new URL("./SECRET-missing.ts", import.meta.url).href,
  loading: "data:text/javascript,process.stderr.write('LOADING\\n');await new Promise((r)=>setTimeout(r,20000));export const start=()=>{};",
};
registerHooks({
  resolve: (specifier, context, next) => (
    specifier === "./serve.ts" && context.parentURL?.endsWith("/src/cli.ts") === true
      ? { url: TARGETS[mode ?? ""] ?? import.meta.url, shortCircuit: true }
      : next(specifier, context)
  ),
});

export function start(host: ServeHost, life: Lifecycle): void {
  if (mode === "throws") throw new Error("SECRET start");
  const client = C.createExplorerDatasetClient({
    transport: {
      send: (_request: C.ExplorerHttpRequest, signal: AbortSignal): Promise<C.ExplorerHttpResponse> => {
        log("READ");
        if (mode === "fault") setTimeout(() => { throw new Error("SECRET fault"); }, 0);
        if (mode === "rejection") void Promise.reject(new Error("SECRET rejection"));
        // Never settles, ignores its abort and keeps the process alive.
        if (mode === "stuck") { setInterval(() => {}, 1000); return new Promise(() => {}); }
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => { log("ABORTED"); resolve({ kind: "failure", failure: "cancelled" }); }, { once: true });
        });
      },
    },
    clock: { now: host.utcNow },
    networks: { testnet: true },
  });
  if (!client.ok) throw new Error("fixture client");
  const made = createGatedCore({
    client: client.value, parseSearchInput: C.parseSearchInput, parseDatasetRef: C.parseDatasetRef, identity: SERVER_IDENTITY,
    scheduler: host.scheduler,
  }, { testnet: { search: true, resolve: true }, mainnet: { search: false, resolve: false } });
  if (!made.ok) throw new Error("fixture core");
  serve(made.core, host, life);
}
