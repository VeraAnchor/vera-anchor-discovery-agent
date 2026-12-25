// MCP SDK adapter: the accepted core served through @modelcontextprotocol/server over the accepted stdio transport.
// Internal: not exported from the package entry, and the only module that imports the SDK. Importing it starts
// nothing; a server exists only once the later entry point passes `transport` and `factory` to the SDK's serveStdio.
//
// The SDK entry forwards only the message, so what the transport established about a request (typed ID, arrival time,
// inexact limit, cancellation target) is kept here and found again through an internal request ID. The SDK owns era
// choice, initialize, discovery, ping and envelope checks. The core owns every tool decision. This module owns request
// tracking, the peer's ID, cancellation of queued replies, the fixed error text and the final size check.
import {
  isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResultResponse, McpServer, ProtocolError,
} from "@modelcontextprotocol/server";
import type { JSONRPCMessage, JsonSchemaValidator, jsonSchemaValidator, Transport } from "@modelcontextprotocol/server";
import { encodeOutbound, fitToolResponse, rpcErrorMessage } from "./frames.ts";
import type { RequestId } from "./frames.ts";
import type { ToolResult } from "./project.ts";
import type { InboundInfo, StdioCloseReason, StdioTransport } from "./stdio.ts";
import type { CallOutcome, EvidenceCore, ToolDescriptor } from "./tools.ts";

// Requests accepted and not yet answered, `initialize` included. Replies held while the SDK opens can all fall due in
// one turn, and the writer ends the connection above 128 waiting frames, so this stays well below that. It is separate
// from the core's eight execution permits and from the writer's queue, and nothing waits here to run later.
export const UNANSWERED_MAX = 64;

// The one legacy revision served. The current revision is the SDK's own and needs no entry here.
export const LEGACY_PROTOCOL_VERSIONS: readonly string[] = Object.freeze(["2025-11-25"]);

interface Entry {
  readonly id: RequestId;
  readonly method: string;
  // The peer's own params object, as the inbound guard decoded it.
  readonly params: unknown;
  readonly info: InboundInfo;
  readonly controller: AbortController;
  // True once the reply was given to the transport. A second reply is dropped from here on.
  answered: boolean;
  // The transport's count of sink handoffs at which this reply has left the output queue. Until then the reply has
  // reached nobody: the ID stays unanswered and a cancellation withholds the frame (R:80, R:86).
  due: number;
  // The core's result for a tool call, kept for the final size check.
  result: ToolResult | undefined;
}

// What the tool handler may see of a tracked request.
export interface TrackedRequest {
  readonly params: unknown;
  readonly signal: AbortSignal;
  readonly limitInexact: boolean;
  readonly receivedAt: number;
  // Records the core's result so that the reply is measured and, over the bound, replaced once (R:87).
  keep(result: ToolResult): void;
}

export interface AdapterStats {
  // Tracked requests, and peer IDs that point at one.
  readonly live: number;
  readonly ids: number;
  // Messages from either side that were discarded without a reply.
  readonly dropped: number;
  // Null-ID -32600: not a request, or an ID that is still unanswered.
  readonly refused: number;
  // -32603 with the request's own ID: UNANSWERED_MAX requests were already unanswered.
  readonly overloaded: number;
}

export interface SdkAdapter {
  // The transport the SDK entry is given. It starts and closes the stdio transport through it.
  readonly transport: Transport;
  tracked(internal: unknown): TrackedRequest | undefined;
  stats(): AdapterStats;
}

export interface SdkAdapterOptions {
  // Called once, after the SDK was told, when the connection ends.
  readonly onEnd?: (reason: StdioCloseReason) => void;
}

const peerKey = (id: RequestId): string => (typeof id === "string" ? `s${id}` : `n${String(id)}`);
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const ownValue = (o: Record<string, unknown>, key: string): unknown => {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d !== undefined && "value" in d ? d.value : undefined;
};
const ignore = (): void => {};

export function createSdkAdapter(inner: StdioTransport, options?: SdkAdapterOptions): SdkAdapter {
  // By internal ID, which is all the SDK sees, and by the peer's typed ID.
  const live = new Map<number, Entry>();
  const byPeer = new Map<string, number>();
  let next = 1;
  let dropped = 0;
  let refused = 0;
  let overloaded = 0;

  // An entry leaves exactly once. The peer ID is given up only while it still points at this entry, so the end of an
  // older request never touches a newer one that uses the same ID.
  const release = (n: number, e: Entry): void => {
    if (live.get(n) !== e) return;
    live.delete(n);
    if (byPeer.get(peerKey(e.id)) === n) byPeer.delete(peerKey(e.id));
  };
  // Frames the writer has handed to its sink. A queued frame at position p (1 = next) is handed over when this has
  // grown by p, so `due` is this count plus the position, and it changes only when a frame ahead is dropped.
  const handed = (): number => {
    const s = inner.stats();
    return s.framesWritten + (s.activeBytes > 0 ? 1 : 0);
  };
  // The reply was handed to the sink. The peer may have read it, so its ID may be used again.
  const committed = (e: Entry): boolean => e.answered && handed() >= e.due;
  // Fixed replies of the adapter itself. They pass through the same bounded writer as every other frame.
  const answer = (id: RequestId | null, code: number): void => { inner.send(rpcErrorMessage(id, code)).then(ignore, ignore); };

  function inbound(message: object, info: InboundInfo): void {
    const forward = transport.onmessage;
    // Cancellations come first and are never counted, so a full table cannot keep one out.
    if (info.cancels !== undefined) {
      const n = byPeer.get(peerKey(info.cancels));
      const e = n === undefined ? undefined : live.get(n);
      if (n === undefined || e === undefined || e.method === "initialize") return;
      // Stops the core and withholds a reply that is still queued, whatever the SDK's own queue holds. The core keeps
      // the execution permit until the work underneath has stopped. A reply dropped from the queue moves every
      // reply behind it one place forward.
      if (e.answered && !committed(e)) for (const o of live.values()) if (o.due > e.due) o.due--;
      e.controller.abort("cancelled");
      release(n, e);
      forward?.({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: n } });
      return;
    }
    if (info.id === undefined) {
      // Internal IDs are not addressable by a peer: a cancellation reaches the SDK only through the branch above.
      if (isJSONRPCNotification(message) && message.method !== "notifications/cancelled") forward?.(message);
      else dropped++;
      return;
    }
    // The server sends no requests, so an inbound response answers nothing.
    if (isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) { dropped++; return; }
    // The SDK stays silent on an invalid envelope that carries an ID.
    if (!isJSONRPCRequest(message)) { refused++; answer(null, -32600); return; }
    const key = peerKey(info.id);
    const held = byPeer.get(key);
    const prior = held === undefined ? undefined : live.get(held);
    if (held !== undefined && (prior === undefined || !committed(prior))) { refused++; answer(null, -32600); return; }
    // The SDK entry would acknowledge this and hold a subscription open, although the server offers none.
    if (message.method === "subscriptions/listen") { answer(info.id, -32601); return; }
    if (live.size >= UNANSWERED_MAX || typeof forward !== "function") {
      overloaded++;
      answer(info.id, -32603);
      return;
    }
    const n = next++;
    live.set(n, {
      id: info.id, method: message.method, params: message.params, info, controller: new AbortController(),
      answered: false, due: 0, result: undefined,
    });
    byPeer.set(key, n);
    forward({ ...message, id: n });
  }

  // The outbound guard: peer ID restored, fixed error text, final size measured.
  function outbound(message: JSONRPCMessage, e: Entry): object {
    if (isJSONRPCErrorResponse(message)) {
      const data: unknown = message.error.data;
      const supported = isRecord(data) ? ownValue(data, "supported") : undefined;
      return rpcErrorMessage(e.id, message.error.code, Array.isArray(supported) ? supported : undefined);
    }
    if (!isJSONRPCResultResponse(message)) return rpcErrorMessage(e.id, -32603);
    const envelope: object = message.result;
    const wrap = (result: object): object => ({ jsonrpc: "2.0", id: e.id, result });
    if (e.result !== undefined) {
      const fitted = fitToolResponse((r) => wrap({ ...envelope, ...r }), e.result);
      return fitted.kind === "frame" ? wrap({ ...envelope, ...fitted.result }) : rpcErrorMessage(e.id, -32603);
    }
    return encodeOutbound(wrap(envelope)).ok ? wrap(envelope) : rpcErrorMessage(e.id, -32603);
  }

  const transport: Transport = {
    onclose: undefined,
    onerror: undefined,
    onmessage: undefined,
    start: () => inner.start(),
    close: () => inner.close(),
    async send(message: JSONRPCMessage): Promise<void> {
      const n = "id" in message && !("method" in message) && typeof message.id === "number" ? message.id : undefined;
      const e = n === undefined ? undefined : live.get(n);
      // Server requests and notifications, a reply to a cancelled or unknown request, and a second reply.
      if (n === undefined || e === undefined || e.answered) { dropped++; return; }
      const frame = outbound(message, e);
      e.answered = true;
      const sent = inner.send(frame, { signal: e.controller.signal });
      // Handed over at once: nothing is queued, and the count already includes this frame. Otherwise it is last in
      // the queue.
      e.due = handed() + inner.stats().queuedFrames;
      try {
        await sent;
      } finally {
        release(n, e);
      }
    },
  };

  inner.onmessage = inbound;
  // The fixed code only: the SDK's error callback never sees stream text.
  inner.onerror = (code): void => { transport.onerror?.(new Error(code)); };
  inner.onclose = (reason): void => {
    for (const e of live.values()) e.controller.abort("closed");
    live.clear();
    byPeer.clear();
    try {
      transport.onclose?.();
    } finally {
      options?.onEnd?.(reason);
    }
  };

  return {
    transport,
    tracked(internal: unknown): TrackedRequest | undefined {
      const e = typeof internal === "number" ? live.get(internal) : undefined;
      if (e === undefined) return undefined;
      return {
        params: e.params, signal: e.controller.signal, limitInexact: e.info.limitInexact, receivedAt: e.info.receivedAt,
        keep: (result): void => { e.result = result; },
      };
    },
    stats: (): AdapterStats => ({ live: live.size, ids: byPeer.size, dropped, refused, overloaded }),
  };
}

// The core validates every argument. No JSON Schema engine is built or run on a request.
const INERT_VALIDATOR: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

// The wire form of a descriptor, without the core-only `provisional` flag. Every keyword of the frozen schemas is
// copied in its own order; `type` is restated only so that the SDK's listing type is met without an assertion.
export const wireTool = (t: ToolDescriptor) => ({
  name: t.name,
  description: t.description,
  inputSchema: { ...t.inputSchema, type: "object" as const },
  outputSchema: { ...t.outputSchema, type: "object" as const },
  annotations: { ...t.annotations },
});

export interface ServerIdentity {
  readonly name: string;
  readonly version: string;
}

// Low-level handlers on McpServer.server: raw schemas out, core outcomes back, RPC errors stay RPC errors. The SDK's
// registerTool route is not used: it advertises listChanged, turns argument failures into plain text and turns RPC
// errors into tool results (R:69). Every tool call goes through core.call and nowhere else.
export function createSdkServer(core: EvidenceCore, adapter: SdkAdapter, identity: ServerIdentity): McpServer {
  const mcp = new McpServer(
    { name: identity.name, version: identity.version },
    { jsonSchemaValidator: INERT_VALIDATOR, supportedProtocolVersions: [...LEGACY_PROTOCOL_VERSIONS] },
  );
  mcp.server.registerCapabilities({ tools: {} });
  const tools = core.tools.map(wireTool);
  mcp.server.setRequestHandler("tools/list", () => ({ tools }));
  mcp.server.setRequestHandler("tools/call", async (_request, ctx) => {
    const request = adapter.tracked(ctx.mcpReq.id);
    // Cancelled before dispatch, or the connection ended. The SDK withholds the reply, and so does the adapter.
    if (request === undefined) throw new ProtocolError(-32603, "Internal error");
    // The peer's own name and argument object, not the copy the SDK's wire schema produced: that copy drops members.
    const params = isRecord(request.params) ? request.params : {};
    const outcome: CallOutcome = await core.call(ownValue(params, "name"), ownValue(params, "arguments"), {
      signal: request.signal, limitInexact: request.limitInexact, receivedAt: request.receivedAt,
    });
    if (outcome.kind === "result") {
      const { structuredContent, content, isError } = outcome.result;
      request.keep(outcome.result);
      // A mutable copy for the SDK's result type. What is written is the core's own result, restored and measured
      // by the adapter's outbound guard.
      return { structuredContent: { ...structuredContent }, content: [{ type: "text" as const, text: content[0].text }], isError };
    }
    // The message is replaced by the fixed text for its code before anything is written.
    throw new ProtocolError(outcome.kind === "rpc_error" ? outcome.code : -32603, "Internal error");
  });
  return mcp;
}

export interface SdkServing {
  readonly adapter: SdkAdapter;
  // For serveStdio(serving.factory, { transport: serving.adapter.transport }). Synchronous: the core is built first.
  readonly factory: () => McpServer;
}

// Composition for the entry point: one adapter and one synchronous server factory over a core that already exists.
export function createSdkServing(
  core: EvidenceCore, inner: StdioTransport, identity: ServerIdentity, options?: SdkAdapterOptions,
): SdkServing {
  const adapter = createSdkAdapter(inner, options);
  return { adapter, factory: () => createSdkServer(core, adapter, identity) };
}
