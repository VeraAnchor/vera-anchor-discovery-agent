// Stdio transport: newline-delimited JSON-RPC over an injected byte source and byte sink (R:83-89). Internal: not
// exported from the package entry until the MCP SDK adapter is qualified against it.
//
// This module frames, guards and moves bytes. It does not route methods, track requests, admit calls or build
// protocol results: those belong to the SDK adapter and to the accepted core. Importing it starts nothing, and a
// transport touches its streams only between start() and the end of the connection.
import type { Scheduler } from "./admission.ts";
import { rpcErrorMessage } from "./frames.ts";
import { LIMITS } from "./schemas.ts";
import { createFrameReader, READER_LIMITS } from "./stdioReader.ts";
import type { ByteSource, InboundInfo, ReaderStats } from "./stdioReader.ts";
import { createFrameWriter, StdioTransportError, WRITER_LIMITS } from "./stdioWriter.ts";
import type { ByteSink, StdioCloseReason, StdioFailure, WriterStats } from "./stdioWriter.ts";

export { StdioTransportError } from "./stdioWriter.ts";
export type { ByteSink, StdioCloseReason, StdioErrorCode, StdioFailure } from "./stdioWriter.ts";
export type { ByteSource, InboundInfo } from "./stdioReader.ts";

// Every transport-specific bound in one place. Frame maxima are LIMITS.inboundBytes and LIMITS.outboundBytes.
export const STDIO_LIMITS = Object.freeze({ ...WRITER_LIMITS, ...READER_LIMITS, diagnostics: LIMITS.stderrLines });

// Closed set. A sink receives one of these words and nothing else: no input, stream text, path or stack.
export type StdioDiagnostic = StdioFailure | "handler_failed";

export interface StdioTransportOptions {
  readonly source: ByteSource;
  readonly sink: ByteSink;
  // The Evidence Client's strict scan: grammar, depth and duplicate member names.
  readonly isStrictJsonText: (text: string) => boolean;
  // Monotonic clock and timers. The stall cutoff, the reader's turns and `receivedAt` all use it.
  readonly scheduler: Scheduler;
  // Optional. Called at most STDIO_LIMITS.diagnostics times per transport, then never again.
  readonly diagnostic?: (code: StdioDiagnostic) => void;
}

export interface SendOptions {
  // An abort before the frame is handed to the sink withholds it; the send then resolves. Later aborts are inert.
  readonly signal?: AbortSignal;
}

export type StdioStats = ReaderStats & WriterStats & { readonly diagnostics: number };

export interface StdioTransport {
  // Set before start(). Called once per accepted message, in arrival order. A throw or a rejected promise ends the
  // connection with `callback_failed`.
  onmessage: ((message: object, info: InboundInfo) => unknown) | undefined;
  // Called once, before onclose, when the connection ends for any reason but close() or end of input.
  onerror: ((code: StdioFailure) => void) | undefined;
  // Called exactly once, when the connection ends.
  onclose: ((reason: StdioCloseReason) => void) | undefined;
  // Rejects `no_handler`, `already_started` or `closed`. A refused start changes nothing.
  start(): Promise<void>;
  // Rejects `not_started`, `too_large` or `unserializable` without ending the connection. A send that is pending
  // when the connection ends rejects with the close reason; a send after that rejects `closed`.
  send(message: unknown, options?: SendOptions): Promise<void>;
  // Idempotent. Stops intake, discards the unfinished line and unsent frames, rejects their sends with `closed`.
  close(): Promise<void>;
  stats(): StdioStats;
}

const ignore = (): void => {};

// Runs a host callback and observes how it ends. A throw, or a returned promise or thenable that rejects, reaches
// `failed` at most once; nothing of the failure is kept. An async callback therefore never leaves a rejection
// unhandled, and the caller's decision is the same for both kinds of failure.
function observe(call: () => unknown, failed: () => void): void {
  let reported = false;
  const report = (): void => {
    if (reported) return;
    reported = true;
    failed();
  };
  try {
    const result = call();
    if (typeof result === "object" && result !== null) {
      const then = (result as { then?: unknown }).then;
      if (typeof then === "function") (then as (this: unknown, ok: () => void, no: () => void) => unknown).call(result, ignore, report);
    }
  } catch {
    report();
  }
}

export function createStdioTransport(options: StdioTransportOptions): StdioTransport {
  let state: "idle" | "started" | "closed" = "idle";
  let diagnostics = 0;

  function diagnose(code: StdioDiagnostic): void {
    const sink = options.diagnostic;
    if (typeof sink !== "function" || diagnostics >= STDIO_LIMITS.diagnostics) return;
    diagnostics++;
    // A failing sink, synchronous or not, is not given a second report about itself.
    observe(() => sink(code), ignore);
  }

  const handlerFailed = (): void => { diagnose("handler_failed"); };

  function finish(reason: StdioCloseReason): void {
    if (state === "closed") return;
    state = "closed";
    // Releasing timers, listeners and the source runs host code, which may complete a write, send or feed input.
    // Output is shut first, without running any, so neither half is live while the other is released.
    writer.halt();
    reader.stop();
    writer.stop(reason);
    // The end is decided above, once. What onerror and onclose do, now or later, is only reported.
    if (reason !== "closed" && reason !== "input_end") {
      diagnose(reason);
      const onerror = transport.onerror;
      if (typeof onerror === "function") observe(() => onerror(reason), handlerFailed);
    }
    const onclose = transport.onclose;
    if (typeof onclose === "function") observe(() => onclose(reason), handlerFailed);
  }

  const writer = createFrameWriter({
    sink: options.sink,
    scheduler: options.scheduler,
    fatal: finish,
    pressure: (): void => { reader.pressure(); },
  });

  const reader = createFrameReader({
    source: options.source,
    isStrictJsonText: options.isStrictJsonText,
    scheduler: options.scheduler,
    congested: writer.congested,
    reject: (code): void => { writer.send(rpcErrorMessage(null, code), undefined).then(ignore, ignore); },
    deliver: (message, info): void => {
      const handler = transport.onmessage;
      if (typeof handler !== "function") { finish("callback_failed"); return; }
      observe(() => handler(message, info), () => { finish("callback_failed"); });
    },
    fatal: finish,
  });

  const transport: StdioTransport = {
    onmessage: undefined,
    onerror: undefined,
    onclose: undefined,
    start(): Promise<void> {
      if (state === "closed") return Promise.reject(new StdioTransportError("closed"));
      if (state === "started") return Promise.reject(new StdioTransportError("already_started"));
      if (typeof transport.onmessage !== "function") return Promise.reject(new StdioTransportError("no_handler"));
      state = "started";
      try {
        writer.attach();
        reader.attach();
      } catch {
        finish("input_error");
        return Promise.reject(new StdioTransportError("input_error"));
      }
      return Promise.resolve();
    },
    send(message: unknown, sendOptions?: SendOptions): Promise<void> {
      if (state === "idle") return Promise.reject(new StdioTransportError("not_started"));
      return writer.send(message, sendOptions?.signal);
    },
    close(): Promise<void> {
      finish("closed");
      return Promise.resolve();
    },
    stats: (): StdioStats => ({ ...reader.stats(), ...writer.stats(), diagnostics }),
  };
  return transport;
}
