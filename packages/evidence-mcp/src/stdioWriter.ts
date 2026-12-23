// Bounded outbound half of the stdio transport (R:87-88). One complete frame per line, one write per frame, at most
// one frame handed to the sink at a time. Internal: not exported from the package entry.
// The sink is described structurally, so no host stream library is imported; a host Writable satisfies it.
import type { Scheduler } from "./admission.ts";
import { encodeOutbound } from "./frames.ts";

// Transport-specific bounds. The frame maximum itself is LIMITS.outboundBytes, enforced by encodeOutbound.
export const WRITER_LIMITS = Object.freeze({
  // Frames waiting behind the active write, and their bytes including each LF. Above either, the connection ends.
  maxQueuedFrames: 128,
  maxQueuedBytes: 4194304,
  // From these levels the reader holds back input that would cause more output.
  softQueuedFrames: 16,
  softQueuedBytes: 1048576,
  // No write callback and no drain for this long while output is outstanding ends the connection.
  stallMs: 30000,
});

export type OutputFailure = "output_error" | "output_epipe" | "output_closed" | "output_stalled" | "output_backlog";
export type InputFailure = "input_error" | "input_closed" | "input_overrun" | "input_not_bytes";
export type StdioFailure = InputFailure | OutputFailure | "callback_failed";
export type StdioCloseReason = "closed" | "input_end" | StdioFailure;
export type StdioErrorCode = StdioCloseReason | "not_started" | "already_started" | "no_handler" | "too_large" | "unserializable";

// The only error this transport creates. The message is the fixed code: nothing from a peer or a stream is copied in.
export class StdioTransportError extends Error {
  readonly code: StdioErrorCode;
  constructor(code: StdioErrorCode) {
    super(code);
    this.name = "StdioTransportError";
    this.code = code;
  }
}

type Listener = (...args: unknown[]) => void;

export interface ByteSink {
  // One call per frame. False asks the caller to wait for "drain". The callback reports the outcome of this chunk.
  write(chunk: Uint8Array, callback: (error?: Error | null) => void): boolean;
  on(event: string, listener: Listener): unknown;
  off(event: string, listener: Listener): unknown;
  readonly destroyed?: boolean;
}

export interface WriterStats {
  readonly framesWritten: number;
  readonly framesDropped: number;
  readonly bytesWritten: number;
  readonly queuedFrames: number;
  readonly queuedBytes: number;
  readonly activeBytes: number;
  readonly peakQueuedFrames: number;
  readonly peakQueuedBytes: number;
}

export interface WriterDeps {
  readonly sink: ByteSink;
  readonly scheduler: Pick<Scheduler, "set" | "clear">;
  // Ends the connection. The owner answers by calling stop().
  readonly fatal: (code: OutputFailure) => void;
  // Output pressure may have changed in either direction.
  readonly pressure: () => void;
}

export interface FrameWriter {
  attach(): void;
  // Resolves once the sink reported the frame written, or when the frame was dropped because its signal aborted
  // before the handoff. Rejects with a StdioTransportError otherwise. Settles exactly once.
  send(message: unknown, signal: AbortSignal | undefined): Promise<void>;
  congested(): boolean;
  // From here on no frame is accepted or handed to the sink. Runs no host code and settles nothing: stop() follows.
  halt(): void;
  // Idempotent. Rejects every unsettled send with the reason and releases queue, timer and listeners.
  stop(reason: StdioCloseReason): void;
  stats(): WriterStats;
}

interface Entry {
  readonly bytes: Uint8Array;
  readonly resolve: () => void;
  readonly reject: (error: StdioTransportError) => void;
  readonly signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  queued: boolean;
}

const ENCODER = new TextEncoder();

// A fresh read of the flag. Host code may run between two reads, so an earlier answer in the same function is stale.
const abortedNow = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

function failureOf(error: unknown): OutputFailure {
  try {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EPIPE") return "output_epipe";
  } catch { /* an unreadable error is an ordinary output error */ }
  return "output_error";
}

export function createFrameWriter(deps: WriterDeps): FrameWriter {
  const { sink, scheduler } = deps;
  let queue: Entry[] = [];
  let queuedBytes = 0;
  let active: Entry | null = null;
  let needDrain = false;
  let writing = false;
  let attached = false;
  // No further handoff (halt), and everything held was released (stop).
  let stopped = false;
  let released = false;
  let stallTimer: unknown;
  let stallArmed = false;
  let stallGeneration = 0;
  let sinkClosed = false;
  // Write callbacks not yet invoked, and whether one of them reported a failure.
  let outstanding = 0;
  let callbackFailed = false;
  let guarded = false;
  let framesWritten = 0;
  let framesDropped = 0;
  let bytesWritten = 0;
  let peakQueuedFrames = 0;
  let peakQueuedBytes = 0;

  const fail = (code: OutputFailure): void => { if (!stopped) deps.fatal(code); };

  function disarm(): void {
    if (!stallArmed) return;
    stallArmed = false;
    stallGeneration++;
    const timer = stallTimer;
    stallTimer = undefined;
    try { scheduler.clear(timer); } catch { /* the callback checks its generation, so a failed clear leaves it inert */ }
  }

  // The stall clock restarts at each handoff and at each sign of progress, and runs only while output is outstanding:
  // an unanswered write callback or a missing drain, whichever the sink owes.
  function rearm(): void {
    disarm();
    if (stopped || (active === null && !needDrain)) return;
    stallArmed = true;
    const generation = ++stallGeneration;
    let timer: unknown;
    try {
      timer = scheduler.set(() => {
        if (!stallArmed || generation !== stallGeneration) return;
        stallArmed = false;
        stallTimer = undefined;
        fail("output_stalled");
      }, WRITER_LIMITS.stallMs);
    } catch {
      if (generation === stallGeneration) { stallArmed = false; stallTimer = undefined; }
      fail("output_error");
      return;
    }
    // The scheduler is host code: the clock may have been disarmed, or the connection ended, while it ran. The
    // handle it then returned belongs to nothing and is cleared here.
    if (!stallArmed || generation !== stallGeneration) {
      try { scheduler.clear(timer); } catch { /* the callback checks its generation, so it stays inert */ }
      return;
    }
    stallTimer = timer;
  }

  function detach(entry: Entry): void {
    const listener = entry.onAbort;
    if (listener === undefined) return;
    entry.onAbort = undefined;
    try { entry.signal?.removeEventListener("abort", listener); } catch { /* nothing to release */ }
  }

  function drop(entry: Entry): void {
    detach(entry);
    framesDropped++;
    entry.resolve();
  }

  // After the connection ended, a failure of bytes already handed over may still surface as an "error" event. The
  // guard absorbs it. It leaves with the sink's "close", or as soon as every late callback has reported success.
  // A sink that reported a failure and never closes keeps this one inert listener.
  const absorb = (): void => {};
  const onGuardClose = (): void => { sinkClosed = true; unguard(); };
  function guard(): void {
    if (guarded) return;
    guarded = true;
    try { sink.on("error", absorb); sink.on("close", onGuardClose); } catch { /* the sink is unusable; nothing to guard */ }
  }
  function unguard(): void {
    if (!guarded) return;
    guarded = false;
    try { sink.off("error", absorb); sink.off("close", onGuardClose); } catch { /* already gone */ }
  }

  function onWritten(entry: Entry, error: unknown): void {
    outstanding--;
    const failed = error !== null && error !== undefined;
    if (failed) callbackFailed = true;
    if (stopped) {
      if (outstanding === 0 && (!callbackFailed || sinkClosed)) unguard();
      return;
    }
    if (failed) { fail(failureOf(error)); return; }
    if (active !== entry) return;
    active = null;
    framesWritten++;
    bytesWritten += entry.bytes.length;
    entry.resolve();
    rearm();
    pump();
    deps.pressure();
  }

  function pump(): void {
    if (writing) return;
    writing = true;
    try {
      while (!stopped && active === null && !needDrain) {
        const entry = queue.shift();
        if (entry === undefined) break;
        entry.queued = false;
        queuedBytes -= entry.bytes.length;
        // Owned from here to the handoff. The signal, the sink's getter and the scheduler are host code and may end
        // the connection or cancel the frame while they run: stop() still finds this entry and settles it.
        active = entry;
        detach(entry);
        let withheld = entry.signal?.aborted === true;
        let write: ByteSink["write"] | undefined;
        if (!withheld) {
          let gone = false;
          try { gone = sink.destroyed === true; } catch { gone = true; }
          if (gone) { fail("output_closed"); break; }
          rearm();
          // Looked up before the last checks: an accessor is host code too.
          try { write = sink.write; } catch { fail("output_error"); break; }
          // The last moment a cancelled frame can be withheld (R:80). After the handoff the bytes cannot be recalled.
          withheld = entry.signal?.aborted === true;
        }
        // Nothing but the write follows these checks.
        if (stopped || active !== entry) break;
        if (withheld) { active = null; disarm(); drop(entry); continue; }
        // A callback is owed from the handoff on, not before.
        outstanding++;
        let called = false;
        let accepted: boolean;
        try {
          // A sink without the method throws here, like one whose method throws.
          accepted = (write as ByteSink["write"]).call(sink, entry.bytes, (error?: Error | null): void => {
            if (called) return;
            called = true;
            onWritten(entry, error);
          });
        } catch {
          if (!called) { called = true; outstanding--; }
          fail("output_error");
          break;
        }
        if (stopped) break;
        if (accepted !== true) { needDrain = true; rearm(); }
      }
    } finally {
      writing = false;
    }
  }

  const onDrain = (): void => {
    if (stopped) return;
    needDrain = false;
    rearm();
    pump();
    deps.pressure();
  };
  const onError = (error: unknown): void => { fail(failureOf(error)); };
  const onClose = (): void => { sinkClosed = true; fail("output_closed"); };

  function send(message: unknown, signal: AbortSignal | undefined): Promise<void> {
    if (stopped) return Promise.reject(new StdioTransportError("closed"));
    if (!attached) return Promise.reject(new StdioTransportError("not_started"));
    if (signal?.aborted === true) { framesDropped++; return Promise.resolve(); }
    const encoded = encodeOutbound(message);
    // Serialization runs the message's own toJSON: the connection may have ended, or the signal aborted, inside it.
    // Nothing is queued on a stopped writer, where no path would settle it, nor for a cancelled frame.
    if (stopped) return Promise.reject(new StdioTransportError("closed"));
    if (abortedNow(signal)) { framesDropped++; return Promise.resolve(); }
    if (!encoded.ok) return Promise.reject(new StdioTransportError(encoded.reason));
    const bytes = new Uint8Array(encoded.bytes + 1);
    const done = ENCODER.encodeInto(encoded.text, bytes);
    if (done.written !== encoded.bytes || done.read !== encoded.text.length) {
      return Promise.reject(new StdioTransportError("unserializable"));
    }
    bytes[encoded.bytes] = 0x0a;
    if (queue.length >= WRITER_LIMITS.maxQueuedFrames || queuedBytes + bytes.length > WRITER_LIMITS.maxQueuedBytes) {
      fail("output_backlog");
      return Promise.reject(new StdioTransportError("output_backlog"));
    }
    return new Promise<void>((resolve, reject) => {
      const entry: Entry = { bytes, resolve, reject, signal, onAbort: undefined, queued: true };
      queue.push(entry);
      queuedBytes += bytes.length;
      pump();
      if (entry.queued) {
        if (queue.length > peakQueuedFrames) peakQueuedFrames = queue.length;
        if (queuedBytes > peakQueuedBytes) peakQueuedBytes = queuedBytes;
        if (signal !== undefined) {
          const onAbort = (): void => {
            if (!entry.queued) return;
            const at = queue.indexOf(entry);
            if (at === -1) return;
            queue.splice(at, 1);
            entry.queued = false;
            queuedBytes -= entry.bytes.length;
            drop(entry);
            deps.pressure();
          };
          entry.onAbort = onAbort;
          try { signal.addEventListener("abort", onAbort, { once: true }); } catch { entry.onAbort = undefined; }
          // A signal that aborted before the listener was in place fires no event for it.
          if (entry.queued && signal.aborted === true) onAbort();
        }
      }
      if (!stopped) deps.pressure();
    });
  }

  function stop(reason: StdioCloseReason): void {
    if (released) return;
    released = true;
    stopped = true;
    disarm();
    const pending = queue;
    const current = active;
    queue = [];
    queuedBytes = 0;
    active = null;
    needDrain = false;
    if (attached) {
      try { sink.off("drain", onDrain); sink.off("error", onError); sink.off("close", onClose); } catch { /* already gone */ }
      if (!sinkClosed && (outstanding > 0 || callbackFailed)) guard();
    }
    if (current !== null) current.reject(new StdioTransportError(reason));
    for (const entry of pending) {
      entry.queued = false;
      detach(entry);
      entry.reject(new StdioTransportError(reason));
    }
  }

  return Object.freeze({
    attach(): void {
      if (attached || stopped) return;
      attached = true;
      sink.on("drain", onDrain);
      sink.on("error", onError);
      sink.on("close", onClose);
    },
    send,
    congested: (): boolean => (
      needDrain || queue.length >= WRITER_LIMITS.softQueuedFrames || queuedBytes >= WRITER_LIMITS.softQueuedBytes
    ),
    halt: (): void => { stopped = true; },
    stop,
    stats: (): WriterStats => ({
      framesWritten, framesDropped, bytesWritten, queuedFrames: queue.length, queuedBytes,
      activeBytes: active === null ? 0 : active.bytes.length, peakQueuedFrames, peakQueuedBytes,
    }),
  });
}
