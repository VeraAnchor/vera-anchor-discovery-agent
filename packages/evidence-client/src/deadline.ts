// Client-owned hard deadline around one transport call. Internal: not exported from the package root.
// This is the only module that touches a timer or a monotonic clock, and only while a call is pending.
//
// The race is decided once and never revisited. Elapsed time on the monotonic clock decides it, not callback order:
// - the timer fires: only a wake-up, because a runtime may deliver it early. Expired if the full deadline has elapsed;
//   otherwise the timer is armed again for what is left;
// - the call settles with the full deadline already elapsed: expired, even if the timer callback is still queued;
// - the call settles earlier: settled.
// Code that blocks the event loop cannot be interrupted. Its late result is still classified as expired.

export interface Scheduler {
  // Monotonic milliseconds.
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}

export const SYSTEM_SCHEDULER: Scheduler = Object.freeze({
  now: () => performance.now(),
  set: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clear: (timer: unknown) => clearTimeout(timer as number),
});

export interface Deadline {
  readonly scheduler: Scheduler;
  readonly ms: number;
}

export type Settlement =
  | { readonly kind: "settled"; readonly value: unknown }
  | { readonly kind: "rejected" }
  | { readonly kind: "expired" };

// The only link from a pending call back to its operation. Null once the race is decided.
export interface SettlementCell {
  live: ((s: Settlement) => void) | null;
}

// A reaction cannot be removed from a promise, so a call that never settles keeps this frame for as long as the promise
// itself is kept. It is module-level and takes only the cell so that the frame can reach nothing else: after the race is
// decided, what remains is an empty cell that drops a late fulfillment and consumes a late rejection.
async function observe(value: unknown, cell: SettlementCell): Promise<void> {
  let s: Settlement;
  try { s = { kind: "settled", value: await value }; } catch { s = { kind: "rejected" }; }
  cell.live?.(s);
}

// start receives the whole milliseconds left and is not called when none are left. onExpire runs after the race is
// decided, so nothing it triggers can change the result. The returned promise never rejects. A late fulfillment or
// rejection is consumed and dropped unread. cell is a parameter only so that tests can watch it being emptied.
export function raceDeadline(
  deadline: Deadline, start: (remainingMs: number) => unknown, onExpire: () => void, cell: SettlementCell = { live: null },
): Promise<Settlement> {
  const { scheduler, ms } = deadline;
  return new Promise((resolve) => {
    const began = scheduler.now();
    const left = () => ms - (scheduler.now() - began);
    let timer: unknown;
    const finish = (s: Settlement) => {
      cell.live = null;
      scheduler.clear(timer);
      resolve(s);
    };
    const expire = () => {
      finish({ kind: "expired" });
      onExpire();
    };
    const settle = (s: Settlement) => {
      if (left() > 0) finish(s);
      else expire();
    };
    const wake = () => {
      if (cell.live === null) return;
      const rest = left();
      // Rounded up, so never a zero delay.
      if (rest > 0) timer = scheduler.set(wake, Math.ceil(rest));
      else expire();
    };
    cell.live = settle;
    timer = scheduler.set(wake, ms);
    const remaining = Math.floor(left());
    if (remaining < 1) return expire();
    let value: unknown;
    try { value = start(remaining); } catch { return settle({ kind: "rejected" }); }
    void observe(value, cell);
  });
}
