// Production composition: the Explorer transport, the Evidence Client, the accepted core, the stdio transport and the SDK
// adapter, served by the SDK's serveStdio. Internal: loaded by the executable only. It adds no dispatch, parsing,
// admission or deadline.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createExplorerDatasetClient, isStrictJsonText, parseDatasetRef, parseSearchInput } from "@veraanchor/evidence-client";
import type { Scheduler } from "./admission.ts";
import type { Lifecycle } from "./lifecycle.ts";
import { SERVER_NAME } from "./schemas.ts";
import { createSdkServing } from "./sdkServer.ts";
import { createStdioTransport } from "./stdio.ts";
import type { ByteSink, ByteSource } from "./stdio.ts";
import { createGatedCore, QUALIFIED } from "./tools.ts";
import type { CoreConstruction, EvidenceCore, QualificationFlags } from "./tools.ts";
import { createExplorerHttpTransport } from "./transportNode.ts";
import type { NodeHttp } from "./transportNode.ts";

// The package version, as a literal: no manifest is read at run time. A test pins it to package.json (S:34).
export const SERVER_IDENTITY = Object.freeze({ name: SERVER_NAME, version: "0.0.0" });

export interface ServeHost {
  readonly stdin: ByteSource;
  readonly stdout: ByteSink;
  readonly scheduler: Scheduler;
  // DNS, TLS and HTTP for the Explorer transport. Untouched until a qualified read is dispatched.
  readonly net: NodeHttp;
  // UTC instant for the client's receipts. No result carries it.
  readonly utcNow: () => string;
}

export type CoreHost = Pick<ServeHost, "scheduler" | "utcNow" | "net">;

// The one composition. The same flags build the client and the gate, so an operation that is off is refused twice before
// the transport. The flags parameter is a test boundary, as in createGatedCore: production passes QUALIFIED only.
export function composeCore(host: CoreHost, flags: QualificationFlags): CoreConstruction {
  const { scheduler, utcNow, net } = host;
  let core: EvidenceCore | null = null;
  // The core starts its own 60 s pause on every 429 and never shortens one, so the longer of the two holds (D2).
  const transport = createExplorerHttpTransport({ net, scheduler, onRetryAfter: (ms) => { core?.admission.cooldown(ms); } });
  const client = createExplorerDatasetClient({ transport, clock: { now: utcNow }, networks: flags });
  if (!client.ok) return { ok: false, reason: "deps_invalid" };
  const made = createGatedCore({ client: client.value, parseSearchInput, parseDatasetRef, identity: SERVER_IDENTITY, scheduler }, flags);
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
  const { adapter, factory } = createSdkServing(core, transport, SERVER_IDENTITY, { onEnd: (reason) => { life.ended(reason); } });
  // Starts the transport itself.
  const handle = serveStdio(factory, { transport: adapter.transport, onerror: () => { life.sdkError(); } });
  life.attach(() => handle.close());
}

export function start(host: ServeHost, life: Lifecycle): void {
  const made = createProductionCore(host);
  if (made.ok) serve(made.core, host, life);
  else life.refuse("startup_failed");
}
