// Admission and call supervision (R:74-80). Independent of streams, of the client and of any timer but the injected
// scheduler. State kept between calls: permit count, bucket level and stamp, cooldown end and a cooldown span whose start
// could not be read. Nothing about evidence.
import { LIMITS } from "./schemas.ts";

export interface Scheduler {
  // Monotonic milliseconds, fractions allowed. A clock that runs backwards is outside this contract.
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}

export interface Permit {
  // Idempotent: a permit is returned exactly once however often this is called.
  release(): void;
}

export interface Admission {
  // One of LIMITS.maxConcurrentCalls permits, synchronously, or null. Never queues.
  tryAcquire(): Permit | null;
  active(): number;
  // For an eligible read only, at dispatch: process cooldown first, then the bucket. True charges exactly one token.
  // `at` is the clock sample the caller has already judged; without it the clock is read here.
  admitRead(at?: number): boolean;
  // Starts or extends the process-wide cooldown. Never shortens an active one. An unusable value means the default.
  // On an unreadable clock the span stays pending: nothing is admitted until the next readable sample starts it.
  cooldown(ms: number): void;
  // Whether a read may be sent now: false during the process cooldown or while the clock is unreadable. Charges nothing
  // and changes nothing. For the further reads of one call that admitRead has already charged.
  mayRead(): boolean;
}

// A usable clock reading: finite, and small enough that whole milliseconds are still exact.
const isReading = (v: number): boolean => Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER;

// True while budget is left. An unreadable clock, now or at intake, leaves none.
export function withinBudget(now: number, startedAt: number, budgetMs: number): boolean {
  return isReading(now) && isReading(startedAt) && budgetMs - (now - startedAt) > 0;
}

export function createAdmission(clock: Pick<Scheduler, "now">): Admission {
  let active = 0;
  let level: number = LIMITS.bucketCapacity;
  let stamp: number | null = null;
  let cooldownEnd: number | null = null;
  // The longest cooldown span recorded while the clock was unreadable, 0 for none.
  let pendingSpan = 0;

  function extendCooldown(now: number, span: number): void {
    const end = now + Math.max(span, pendingSpan);
    pendingSpan = 0;
    if (cooldownEnd === null || end > cooldownEnd) cooldownEnd = end;
  }

  function tryAcquire(): Permit | null {
    if (active >= LIMITS.maxConcurrentCalls) return null;
    active++;
    let held = true;
    return Object.freeze({
      release(): void {
        if (!held) return;
        held = false;
        active--;
      },
    });
  }

  function admitRead(at?: number): boolean {
    const now = at === undefined ? clock.now() : at;
    // An unreadable clock admits nothing.
    if (!isReading(now)) return false;
    if (pendingSpan > 0) extendCooldown(now, pendingSpan);
    if (cooldownEnd !== null) {
      if (now < cooldownEnd) return false;
      cooldownEnd = null;
    }
    // Continuous refill, capped. A clock that runs backwards refills nothing.
    if (stamp !== null && now > stamp) {
      level = Math.min(LIMITS.bucketCapacity, level + ((now - stamp) / 1000) * LIMITS.refillPerSecond);
    }
    if (stamp === null || now > stamp) stamp = now;
    if (level < 1) return false;
    level -= 1;
    return true;
  }

  function cooldown(ms: number): void {
    // Called from the settlement step: a clock fault here means an unreadable clock, never a skipped cooldown and never
    // an endless one.
    let now: number;
    try { now = clock.now(); } catch { now = Number.NaN; }
    const span = Number.isSafeInteger(ms) && ms > 0 ? ms : LIMITS.defaultCooldownMs;
    if (isReading(now)) extendCooldown(now, span);
    else pendingSpan = Math.max(pendingSpan, span);
  }

  function mayRead(): boolean {
    let now: number;
    try { now = clock.now(); } catch { return false; }
    // A span still waiting for a readable clock is a cooldown that has not ended.
    if (!isReading(now) || pendingSpan > 0) return false;
    return cooldownEnd === null || now >= cooldownEnd;
  }

  return Object.freeze({ tryAcquire, active: () => active, admitRead, cooldown, mayRead });
}

export type Supervised =
  | { readonly kind: "value"; readonly value: unknown }
  | { readonly kind: "rejected" }
  | { readonly kind: "expired" }
  | { readonly kind: "cancelled" }
  // The admit hook refused the read. Nothing was dispatched or charged.
  | { readonly kind: "refused" }
  // The scheduler or a hook faulted. Fixed, with nothing of the fault.
  | { readonly kind: "failed" };

const REJECTED: Supervised = Object.freeze({ kind: "rejected" });
const EXPIRED: Supervised = Object.freeze({ kind: "expired" });
const CANCELLED: Supervised = Object.freeze({ kind: "cancelled" });
const REFUSED: Supervised = Object.freeze({ kind: "refused" });
const FAILED: Supervised = Object.freeze({ kind: "failed" });

export interface Supervision {
  readonly scheduler: Scheduler;
  // Monotonic time captured at tool call intake. The budget is never restarted (R:77-78).
  readonly startedAt: number;
  readonly budgetMs: number;
  // The caller's cancellation signal. Never handed downstream.
  readonly signal: AbortSignal | undefined;
  // Receives a separate downstream signal, aborted on expiry or cancellation (R:79).
  readonly run: (downstream: AbortSignal) => unknown;
  // Asked once, immediately before run, with the dispatch sample: a clock reading taken after the timer is armed and
  // already judged for cancellation and budget. False refuses the read: run is not invoked. This is where an eligible
  // read is charged, so undispatched work costs nothing (R:76). Without this hook there is no charge and no such sample.
  readonly admit?: (now: number) => boolean;
  // Called exactly once, when the work has really stopped: with the settlement when run settles, or with nothing at
  // once if it never started. It runs before the call is decided, so what it records is in force before the capacity
  // it returns can be reused. A read that ignores its abort keeps its capacity until then (R:76).
  readonly onSettled: (settled?: Supervised) => void;
}

// The only link from live work, an armed timer or the abort listener back to its call. A reaction cannot be removed from
// a promise and a scheduler may keep a timer it was asked to clear, so none of them is given the call itself. Each part
// is emptied at its single use: what a decided call leaves behind is the settlement hook, until the work has stopped.
interface CallCell {
  live: { settle(outcome: Supervised): void; wake(): void; cancel(): void } | null;
  onSettled: Supervision["onSettled"] | null;
}

function workStopped(cell: CallCell, settled?: Supervised): void {
  const hook = cell.onSettled;
  cell.onSettled = null;
  try { hook?.(settled); } catch { /* a faulty hook cannot strand the call */ }
}

function workSettled(cell: CallCell, settled: Supervised): void {
  workStopped(cell, settled);
  cell.live?.settle(settled);
}

// Module-level, so that these callbacks and this frame can reach the cell and nothing else of the call.
const wakeOf = (cell: CallCell) => (): void => { cell.live?.wake(); };
const cancelOf = (cell: CallCell) => (): void => { cell.live?.cancel(); };
async function observe(value: unknown, cell: CallCell): Promise<void> {
  let s: Supervised;
  try { s = { kind: "value", value: await value }; } catch { s = REJECTED; }
  // Every call made here is guarded; this keeps even an unforeseen fault from becoming an unhandled rejection.
  try { workSettled(cell, s); } catch { /* nothing of the fault is kept */ }
}

// The downstream abort reason. A primitive: the default reason is an error whose captured stack keeps the frames of
// whoever aborted, and with them the caller, for as long as a live read keeps its signal.
const STOPPED = "call_ended";

// Decides one call exactly once. Every clock sample, at the start, at dispatch, at a timer wake-up and when run settles,
// is judged by one rule, in this order:
// - caller abort, even one made inside the clock read: cancelled, whatever else is true (R:80);
// - a clock that throws: failed;
// - elapsed >= budget, or an unreadable clock: expired. Elapsed time decides, not callback order; a late value is discarded.
// Only then: a refusal by the admit hook is refused and run is never invoked; otherwise the settled value, or rejected
// when run throws or rejects. Any other scheduler or hook fault is failed, unless the caller has cancelled.
// The scheduler may act on the call from inside its own methods. A handle that set returns after the call was decided is
// cleared there and then. On any decision the abort listener and the timer are released independently of each other; a
// timer that cannot be cleared fails the call (its wake-up is inert) unless the call is cancelled.
// The returned promise never rejects. A timer cannot interrupt code that blocks the event loop.
export function supervise(s: Supervision): Promise<Supervised> {
  const { scheduler, startedAt, budgetMs, signal, admit } = s;
  let run: Supervision["run"] | null = s.run;
  const cell: CallCell = { live: null, onSettled: s.onSettled };
  return new Promise((resolve) => {
    const downstream = new AbortController();
    const onAbort = cancelOf(cell);
    let link: AbortSignal | undefined;
    let timer: { readonly handle: unknown } | null = null;
    let arms = 0;
    let started = false;

    const clear = (handle: unknown): boolean => {
      try { scheduler.clear(handle); return true; } catch { return false; }
    };
    // Both releases are attempted whatever the other does. False when either failed.
    const cleanup = (): boolean => {
      const t = timer;
      timer = null;
      let clean = t === null || clear(t.handle);
      try { link?.removeEventListener("abort", onAbort); } catch { clean = false; }
      link = undefined;
      return clean;
    };
    const decide = (outcome: Supervised): void => {
      if (cell.live === null) return;
      cell.live = null;
      // Nothing was started, so nothing is left to wait for: the capacity goes back now.
      if (!started) workStopped(cell);
      const final = cleanup() || outcome.kind === "cancelled" ? outcome : FAILED;
      resolve(final);
      // After the outcome is fixed, so nothing an abort listener does can change it.
      if (final.kind === "expired" || final.kind === "cancelled" || final.kind === "failed") {
        try { downstream.abort(STOPPED); } catch { /* the outcome is already fixed */ }
      }
    };
    // True once the call is decided. An abort not yet acted on decides it here, ahead of anything else.
    const ended = (): boolean => {
      if (signal?.aborted === true) decide(CANCELLED);
      return cell.live === null;
    };
    const fail = (): void => { if (!ended()) decide(FAILED); };
    // One clock sample under the rule above. Null when the call is decided.
    const sample = (): number | null => {
      let now: number;
      try { now = scheduler.now(); } catch { fail(); return null; }
      if (ended()) return null;
      if (withinBudget(now, startedAt, budgetMs)) return now;
      decide(EXPIRED);
      return null;
    };
    // Rounded up, so the delay is never zero. A handle is kept only if the call is still open and nothing re-armed
    // while set was running.
    const arm = (now: number): void => {
      const n = ++arms;
      let handle: unknown;
      try { handle = scheduler.set(wakeOf(cell), Math.ceil(budgetMs - (now - startedAt))); } catch { fail(); return; }
      if (ended() || n !== arms) clear(handle);
      else timer = { handle };
    };
    cell.live = {
      settle: (outcome) => { if (sample() !== null) decide(outcome); },
      // A runtime may deliver a timer early: re-arm for what is left.
      wake: () => { const now = sample(); if (now !== null) arm(now); },
      cancel: () => decide(CANCELLED),
    };

    const begun = sample();
    if (begun === null) return;
    try {
      // AbortSignal.any follows the caller's abort state itself; an earlier listener cannot hide the abort from it.
      link = signal === undefined ? undefined : AbortSignal.any([signal]);
      link?.addEventListener("abort", onAbort, { once: true });
    } catch { fail(); return; }
    arm(begun);
    if (ended()) return;
    if (admit !== undefined) {
      const now = sample();
      if (now === null) return;
      let admitted: boolean;
      try { admitted = admit(now) === true; } catch { fail(); return; }
      if (ended()) return;
      if (!admitted) { decide(REFUSED); return; }
    }
    const work = run;
    run = null;
    if (work === null) { fail(); return; }
    started = true;
    let value: unknown;
    try { value = work(downstream.signal); } catch { workSettled(cell, REJECTED); return; }
    void observe(value, cell);
  });
}
