// Production composition: the Explorer transport, the Evidence Client, the accepted core, the stdio transport and the SDK
// adapter, served by the SDK's serveStdio. Internal: loaded by the executable only. It adds no dispatch, parsing,
// admission or deadline.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  createExplorerDatasetClient, createPublicationObservationSnapshot, isStrictJsonText, parseDatasetRef, parseSearchInput,
} from "@veraanchor/evidence-client";
import type { Scheduler } from "./admission.ts";
import type { Lifecycle } from "./lifecycle.ts";
import { SERVER_NAME } from "./schemas.ts";
import { createSdkServing } from "./sdkServer.ts";
import { createStdioTransport } from "./stdio.ts";
import type { ByteSink, ByteSource } from "./stdio.ts";
import { createGatedCore, QUALIFIED } from "./tools.ts";
import type { CoreConstruction, CoreDeps, EvidenceCore, ObservationDeps, ObservationFlags, QualificationFlags } from "./tools.ts";
import { createExplorerHttpTransport } from "./transportNode.ts";
import type { NodeHttp, TransportDeps } from "./transportNode.ts";

// The package version, as a literal: no manifest is read at run time. A test pins it to package.json (S:34).
export const SERVER_IDENTITY = Object.freeze({ name: SERVER_NAME, version: "0.0.0" });

export interface ServeHost {
  readonly stdin: ByteSource;
  readonly stdout: ByteSink;
  readonly scheduler: Scheduler;
  // DNS, TLS and HTTP for the Explorer transport. Untouched until a qualified read is dispatched.
  readonly net: NodeHttp;
  // UTC instant for the client's receipts. No result of the release build carries it.
  readonly utcNow: () => string;
  // Bytes from the platform's secure random source, for resolution handles. Untouched while observation is off.
  readonly randomBytes: (n: number) => Uint8Array;
}

export type CoreHost = Pick<ServeHost, "scheduler" | "utcNow" | "net"> & Partial<Pick<ServeHost, "randomBytes">>;

// Publication observation, as a test boundary only: production passes none, so it builds no observer and no handle store,
// and this module does not import the Mirror modules. The observer comes in as its factory, createMirrorObserver.
export interface ObservationWiring {
  readonly networks: ObservationFlags;
  readonly createObserver: (deps: TransportDeps & { readonly mayRead: () => boolean }) => ObservationDeps["resolver"];
}

// The one composition. The same flags build the client and the gate, so an operation that is off is refused twice before
// the transport. The flags parameter is a test boundary, as in createGatedCore: production passes QUALIFIED only.
export function composeCore(host: CoreHost, flags: QualificationFlags, observation?: ObservationWiring): CoreConstruction {
  const { scheduler, utcNow, net, randomBytes } = host;
  let core: EvidenceCore | null = null;
  // The core starts its own 60 s pause on every 429 and never shortens one, so the longer of the two holds (D2). One
  // cooldown for both sources: a 429 from either holds back the reads of both.
  const onRetryAfter = (ms: number): void => { core?.admission.cooldown(ms); };
  const transport = createExplorerHttpTransport({ net, scheduler, onRetryAfter });
  const client = createExplorerDatasetClient({ transport, clock: { now: utcNow }, networks: flags });
  if (!client.ok) return { ok: false, reason: "deps_invalid" };
  const deps: CoreDeps = { client: client.value, parseSearchInput, parseDatasetRef, identity: SERVER_IDENTITY, scheduler };
  let made: CoreConstruction;
  if (observation === undefined) {
    made = createGatedCore(deps, flags);
  } else {
    if (typeof randomBytes !== "function") return { ok: false, reason: "deps_invalid" };
    // The call's one token is charged by the core at dispatch. Each further Mirror read of that call asks only whether
    // the shared cooldown has begun in the meantime.
    const resolver = observation.createObserver({ net, scheduler, onRetryAfter, mayRead: () => core?.admission.mayRead() === true });
    made = createGatedCore(
      { ...deps, observation: { resolver, createSnapshot: createPublicationObservationSnapshot, randomBytes, utcNow } }, flags, observation.networks,
    );
  }
  if (made.ok) core = made.core;
  return made;
}

export function createProductionCore(host: CoreHost): CoreConstruction {
  return composeCore(host, QUALIFIED);
}

export function serve(core: EvidenceCore, host: ServeHost, life: Lifecycle): void {
  const { stdin, stdout, scheduler } = host;
  // The transport reports stream failures while it is live and removes its listeners at the end. A later error of
  // either stream has nobody left to tell and must not become a fault.
  const late = (): void => {};
  stdin.on("error", late);
  stdout.on("error", late);
  const transport = createStdioTransport({
    source: stdin, sink: stdout, isStrictJsonText, scheduler, diagnostic: (code) => { life.diagnostic(code); },
  });
  // The end of the connection is the end of the session: what the core held for it is released first.
  const { adapter, factory } = createSdkServing(core, transport, SERVER_IDENTITY, { onEnd: (reason) => { core.close(); life.ended(reason); } });
  // Starts the transport itself.
  const handle = serveStdio(factory, { transport: adapter.transport, onerror: () => { life.sdkError(); } });
  life.attach(() => handle.close());
}

export function start(host: ServeHost, life: Lifecycle): void {
  const made = createProductionCore(host);
  if (made.ok) serve(made.core, host, life);
  else life.refuse("startup_failed");
}
