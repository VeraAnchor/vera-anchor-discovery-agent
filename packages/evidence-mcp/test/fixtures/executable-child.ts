// Test-only preload for executable.test.ts. src/cli.ts runs unmodified; the module it loads at start-up is replaced by
// this one, whose start() serves a core with testnet qualification simulated through createGatedCore, over local reads
// that do what SIM_MODE says. This reaches what the release flags never do: work that is outstanding at a shutdown,
// faults, and a load that fails or hangs. No file access, and no network but loopback, in mode `wire` alone, where
// SIM_NO_ROUTE is the number of first connections that have no route instead. Load source-client.ts before it.
import { registerHooks } from "node:module";
import * as C from "../../../evidence-client/src/index.ts";
import type { Lifecycle } from "../../src/lifecycle.ts";
import { composeCore, serve, SERVER_IDENTITY } from "../../src/serve.ts";
import type { ServeHost } from "../../src/serve.ts";
import { createGatedCore } from "../../src/tools.ts";
import { NO_ROUTE, redirected, RIGHT_NAME } from "./tlsServer.ts";

const TESTNET = { testnet: { search: true, resolve: true }, mainnet: { search: false, resolve: false } };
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
  if (mode === "wire") {
    // The production composition and the executable's own network parts, connected to the parent's server on loopback.
    let lost = Number(process.env.SIM_NO_ROUTE ?? 0);
    const to = (): readonly string[] => (lost-- > 0 ? NO_ROUTE : ["127.0.0.1"]);
    const wired = composeCore({ ...host, net: redirected(host.net, Number(process.env.SIM_PORT), [RIGHT_NAME.cert], to) }, TESTNET);
    if (!wired.ok) throw new Error("fixture core");
    serve(wired.core, host, life);
    return;
  }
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
  }, TESTNET);
  if (!made.ok) throw new Error("fixture core");
  serve(made.core, host, life);
}
