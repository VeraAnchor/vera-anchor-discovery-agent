// Bounded inbound half of the stdio transport (R:84-88). Feeds received bytes to the accepted line guard one line at
// a time, in arrival order, and hands each event on exactly once. Internal: not exported from the package entry.
// The source is described structurally, so no host stream library is imported; a host Readable satisfies it.
import type { Scheduler } from "./admission.ts";
import { createInboundGuard } from "./frames.ts";
import type { InboundEvent, RequestId } from "./frames.ts";
import type { InputFailure } from "./stdioWriter.ts";

export const READER_LIMITS = Object.freeze({
  // Work per turn: events handed on, and bytes given to the line guard. Then the reader yields to the scheduler.
  turnFrames: 64,
  turnBytes: 65536,
  // Bytes a source may still deliver after it was asked to pause. Above this, the connection ends.
  lateInputBytes: 262144,
});

type Listener = (...args: unknown[]) => void;

export interface ByteSource {
  // "data" must carry byte chunks (Uint8Array). A source set to decode text ends the connection.
  on(event: string, listener: Listener): unknown;
  off(event: string, listener: Listener): unknown;
  pause(): unknown;
  resume(): unknown;
}

// What the accepted guard established about one message, kept for the adapter. `id` and `cancels` keep their type:
// the string "1" and the number 1 differ. `receivedAt` is the scheduler's monotonic time at which the chunk that
// completed the line arrived; time spent buffered inside the transport does not move it.
export interface InboundInfo {
  readonly id: RequestId | undefined;
  readonly cancels: RequestId | undefined;
  readonly limitInexact: boolean;
  readonly receivedAt: number;
}

export interface ReaderStats {
  readonly framesDelivered: number;
  readonly framesRejected: number;
  readonly bytesRead: number;
  readonly heldInputBytes: number;
  readonly peakHeldInputBytes: number;
  readonly bufferedLineBytes: number;
  readonly paused: boolean;
}

export interface ReaderDeps {
  readonly source: ByteSource;
  readonly isStrictJsonText: (text: string) => boolean;
  readonly scheduler: Scheduler;
  // True while more output should not be caused.
  readonly congested: () => boolean;
  // Queue the fixed null-ID error for a refused line.
  readonly reject: (code: -32700 | -32600) => void;
  readonly deliver: (message: object, info: InboundInfo) => void;
  // Ends the connection. The owner answers by calling stop().
  readonly fatal: (reason: InputFailure | "input_end") => void;
}

export interface FrameReader {
  attach(): void;
  // Output pressure may have changed: continue, pause or resume accordingly.
  pressure(): void;
  // Idempotent. Discards the unfinished line and every received byte not yet handed on, and releases listeners.
  stop(): void;
  stats(): ReaderStats;
}

interface Held { readonly bytes: Uint8Array; readonly at: number }

export function createFrameReader(deps: ReaderDeps): FrameReader {
  const { source, scheduler } = deps;
  const guard = createInboundGuard({ isStrictJsonText: deps.isStrictJsonText });
  // Received chunks not yet fully given to the guard, oldest first, and the position inside the oldest.
  let chunks: Held[] = [];
  let offset = 0;
  let heldBytes = 0;
  let peakHeldBytes = 0;
  let lateBytes = 0;
  // Events of the slice just given to the guard that have not been handed on. A slice ends at its first LF, so the
  // guard yields at most one event for it.
  let pending: InboundEvent[] = [];
  let pendingAt = 0;
  let paused = false;
  let attached = false;
  let stopped = false;
  let pumping = false;
  let yielding = false;
  let yieldGeneration = 0;
  let yieldTimer: unknown;
  // What is left of the current turn. Shared by every caller of pump(): data events, output pressure and write
  // completions all draw on it, and only the scheduled turn refills it.
  let turnFrames: number = READER_LIMITS.turnFrames;
  let turnBytes: number = READER_LIMITS.turnBytes;
  let framesDelivered = 0;
  let framesRejected = 0;
  let bytesRead = 0;

  const fail = (reason: InputFailure | "input_end"): void => { if (!stopped) deps.fatal(reason); };

  // A refused line is answered, and a message with an ID is normally answered too. Both wait while output is
  // congested. A notification causes no output, so it is handed on at once: a cancellation that was already
  // received is not held behind blocked output unless a waiting line precedes it.
  const causesOutput = (event: InboundEvent): boolean => event.kind === "reject" || event.id !== undefined;

  function scheduleTurn(): void {
    if (yielding) return;
    yielding = true;
    const generation = ++yieldGeneration;
    try {
      yieldTimer = scheduler.set(() => {
        if (!yielding || generation !== yieldGeneration) return;
        yielding = false;
        yieldTimer = undefined;
        turnFrames = READER_LIMITS.turnFrames;
        turnBytes = READER_LIMITS.turnBytes;
        pump();
      }, 0);
    } catch {
      yielding = false;
      yieldTimer = undefined;
      fail("input_error");
    }
  }

  function syncFlow(): void {
    if (stopped) return;
    const idle = chunks.length === 0 && pending.length === 0 && !deps.congested();
    try {
      if (idle && paused) { paused = false; lateBytes = 0; source.resume(); }
      else if (!idle && !paused) { paused = true; source.pause(); }
    } catch {
      fail("input_error");
    }
  }

  function turn(): void {
    while (!stopped) {
      const event = pending[0];
      if (event !== undefined) {
        if (causesOutput(event) && deps.congested()) return;
        if (turnFrames === 0) { scheduleTurn(); return; }
        turnFrames--;
        pending.shift();
        if (event.kind === "reject") {
          framesRejected++;
          deps.reject(event.code);
        } else {
          framesDelivered++;
          deps.deliver(event.message, Object.freeze({
            id: event.id, cancels: event.cancels, limitInexact: event.limitInexact, receivedAt: pendingAt,
          }));
        }
        continue;
      }
      const head = chunks[0];
      if (head === undefined) return;
      if (turnBytes === 0) { scheduleTurn(); return; }
      // Look for the LF inside the budget only, so a large chunk without one is never rescanned from its start.
      const window = head.bytes.subarray(offset, Math.min(head.bytes.length, offset + turnBytes));
      const lf = window.indexOf(0x0a);
      const slice = lf === -1 ? window : window.subarray(0, lf + 1);
      const events = guard.push(slice);
      turnBytes -= slice.length;
      offset += slice.length;
      heldBytes -= slice.length;
      if (events.length > 0) { pending = events; pendingAt = head.at; }
      if (offset === head.bytes.length) { chunks.shift(); offset = 0; }
    }
  }

  function pump(): void {
    // A nested call comes from output caused inside this turn; the running turn reads the pressure itself.
    if (pumping || stopped) return;
    // While a yield is owed nothing is handed on, whoever calls: the scheduled turn resumes the work.
    if (!yielding) {
      pumping = true;
      try { turn(); } finally { pumping = false; }
    }
    syncFlow();
  }

  const onData = (chunk: unknown): void => {
    if (stopped) return;
    if (!(chunk instanceof Uint8Array)) { fail("input_not_bytes"); return; }
    if (chunk.length === 0) return;
    bytesRead += chunk.length;
    if (paused) {
      lateBytes += chunk.length;
      if (lateBytes > READER_LIMITS.lateInputBytes) { fail("input_overrun"); return; }
    }
    let at: number;
    try { at = scheduler.now(); } catch { fail("input_error"); return; }
    chunks.push({ bytes: chunk, at });
    heldBytes += chunk.length;
    if (heldBytes > peakHeldBytes) peakHeldBytes = heldBytes;
    pump();
  };
  const onEnd = (): void => { fail("input_end"); };
  const onClose = (): void => { fail("input_closed"); };
  const onError = (): void => { fail("input_error"); };

  return Object.freeze({
    attach(): void {
      if (attached || stopped) return;
      attached = true;
      source.on("data", onData);
      source.on("end", onEnd);
      source.on("close", onClose);
      source.on("error", onError);
      source.resume();
    },
    pressure: pump,
    stop(): void {
      if (stopped) return;
      stopped = true;
      chunks = [];
      pending = [];
      offset = 0;
      heldBytes = 0;
      guard.reset();
      if (yielding) {
        yielding = false;
        yieldGeneration++;
        const timer = yieldTimer;
        yieldTimer = undefined;
        try { scheduler.clear(timer); } catch { /* the callback checks its generation, so it stays inert */ }
      }
      if (!attached) return;
      try {
        source.off("data", onData);
        source.off("end", onEnd);
        source.off("close", onClose);
        source.off("error", onError);
        source.pause();
      } catch { /* the source is already gone */ }
    },
    stats: (): ReaderStats => ({
      framesDelivered, framesRejected, bytesRead, heldInputBytes: heldBytes, peakHeldInputBytes: peakHeldBytes,
      bufferedLineBytes: guard.buffered(), paused,
    }),
  });
}
