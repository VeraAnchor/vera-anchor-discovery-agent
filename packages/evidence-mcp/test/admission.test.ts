// Admission and call supervision on a fake monotonic scheduler. No wall clock, no real timer, no sleeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createAdmission, supervise } from "../src/admission.ts";
import type { Supervised } from "../src/admission.ts";
import { LIMITS } from "../src/schemas.ts";

function fakeScheduler() {
  const timers = new Map<number, { fn: () => void; at: number }>();
  let next = 1;
  const s = {
    t: 0,
    sets: [] as number[],
    clears: 0,
    timers,
    now: () => s.t,
    set: (fn: () => void, ms: number): unknown => { s.sets.push(ms); timers.set(next, { fn, at: s.t + ms }); return next++; },
    clear: (id: unknown): void => { s.clears++; timers.delete(id as number); },
    // Moves the clock, then fires every timer that is due.
    advance(ms: number): void {
      s.t += ms;
      for (const [id, x] of [...timers]) if (x.at <= s.t && timers.delete(id)) x.fn();
    },
    // Fires every timer now, due or not: a runtime delivering early.
    fireEarly(): void { for (const [id, x] of [...timers]) if (timers.delete(id)) x.fn(); },
  };
  return s;
}

function deferred() {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = async (): Promise<void> => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

// One supervised call with observable state.
function start(over: { budgetMs?: number; startedAt?: number; signal?: AbortSignal; run?: (d: AbortSignal) => unknown } = {}, sched = fakeScheduler()) {
  const d = deferred();
  const state = { sched, d, runs: 0, settled: 0, downstream: undefined as AbortSignal | undefined, result: undefined as Supervised | undefined };
  const p = supervise({
    scheduler: sched, startedAt: over.startedAt ?? sched.t, budgetMs: over.budgetMs ?? 10000, signal: over.signal,
    run: (down) => { state.runs++; state.downstream = down; return over.run ? over.run(down) : d.promise; },
    onSettled: () => { state.settled++; },
  });
  void p.then((r) => { state.result = r; });
  return { ...state, state, p };
}

// ---- Permits ----

test("eight permits are granted and the ninth is refused at once", () => {
  const a = createAdmission(fakeScheduler());
  const permits = Array.from({ length: 8 }, () => a.tryAcquire());
  assert.ok(permits.every((p) => p !== null));
  assert.equal(a.active(), 8);
  assert.equal(a.tryAcquire(), null);
  assert.equal(a.tryAcquire(), null);
  assert.equal(a.active(), 8);
});

test("there is no queue: a refused caller is not served when a permit is released", () => {
  const a = createAdmission(fakeScheduler());
  const permits = Array.from({ length: 8 }, () => a.tryAcquire());
  assert.equal(a.tryAcquire(), null);
  permits[0]?.release();
  assert.equal(a.active(), 7);
  const next = a.tryAcquire();
  assert.ok(next !== null);
  assert.equal(a.active(), 8);
  assert.equal(a.tryAcquire(), null);
});

test("a permit is returned exactly once", () => {
  const a = createAdmission(fakeScheduler());
  const p = a.tryAcquire();
  const q = a.tryAcquire();
  p?.release();
  p?.release();
  p?.release();
  assert.equal(a.active(), 1);
  q?.release();
  assert.equal(a.active(), 0);
  assert.equal(Object.isFrozen(p), true);
});

test("seven, eight and nine: below, at and above the cap", () => {
  const a = createAdmission(fakeScheduler());
  for (let i = 0; i < 7; i++) assert.ok(a.tryAcquire() !== null);
  assert.equal(a.active(), 7);
  assert.ok(a.tryAcquire() !== null);
  assert.equal(a.active(), LIMITS.maxConcurrentCalls);
  assert.equal(a.tryAcquire(), null);
});

// ---- Bucket and cooldown ----

test("the bucket starts full, charges one token per read and refuses when empty", () => {
  const s = fakeScheduler();
  const a = createAdmission(s);
  for (let i = 0; i < 30; i++) assert.equal(a.admitRead(), true, String(i));
  assert.equal(a.admitRead(), false);
  assert.equal(a.admitRead(), false);
});

test("refill is continuous at half a token a second and capped at capacity", () => {
  const s = fakeScheduler();
  const a = createAdmission(s);
  for (let i = 0; i < 30; i++) a.admitRead();
  s.t += 1999;
  assert.equal(a.admitRead(), false);
  s.t += 1;
  assert.equal(a.admitRead(), true);
  assert.equal(a.admitRead(), false);
  s.t += 3000;
  assert.equal(a.admitRead(), true);
  assert.equal(a.admitRead(), false);
  // A long idle period never stores more than the capacity.
  s.t += 10_000_000;
  for (let i = 0; i < 30; i++) assert.equal(a.admitRead(), true, String(i));
  assert.equal(a.admitRead(), false);
});

test("a clock that runs backwards or is unreadable refills and admits nothing", () => {
  const s = fakeScheduler();
  s.t = 5000;
  const a = createAdmission(s);
  for (let i = 0; i < 30; i++) a.admitRead();
  s.t = 0;
  assert.equal(a.admitRead(), false);
  s.t = 5000;
  assert.equal(a.admitRead(), false);
  s.t = Number.NaN;
  assert.equal(a.admitRead(), false);
  s.t = 7000;
  assert.equal(a.admitRead(), true);
});

test("cooldown refuses reads until it ends, comes before the bucket and charges nothing", () => {
  const s = fakeScheduler();
  const a = createAdmission(s);
  a.cooldown(LIMITS.defaultCooldownMs);
  for (let i = 0; i < 100; i++) assert.equal(a.admitRead(), false);
  s.t = 59999;
  assert.equal(a.admitRead(), false);
  s.t = 60000;
  // All thirty tokens are still there: the refused reads were never charged.
  for (let i = 0; i < 30; i++) assert.equal(a.admitRead(), true, String(i));
  assert.equal(a.admitRead(), false);
});

test("an active cooldown is never shortened; an unusable value means the default", () => {
  const s = fakeScheduler();
  const a = createAdmission(s);
  a.cooldown(120000);
  a.cooldown(1000);
  s.t = 119999;
  assert.equal(a.admitRead(), false);
  s.t = 120000;
  assert.equal(a.admitRead(), true);

  for (const bad of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "60" as unknown as number]) {
    const s2 = fakeScheduler();
    const b = createAdmission(s2);
    b.cooldown(bad);
    s2.t = 59999;
    assert.equal(b.admitRead(), false);
    s2.t = 60000;
    assert.equal(b.admitRead(), true);
  }
});

test("cooldown and bucket do not touch permits", () => {
  const a = createAdmission(fakeScheduler());
  a.cooldown(60000);
  assert.equal(a.admitRead(), false);
  assert.ok(a.tryAcquire() !== null);
  assert.equal(a.active(), 1);
});

// ---- Supervision ----

test("a value that settles inside the budget is returned and the timer is cleared", async () => {
  const c = start();
  assert.equal(c.state.runs, 1);
  assert.deepEqual(c.sched.sets, [10000]);
  c.sched.t = 9999;
  c.d.resolve("v");
  assert.deepEqual(await c.p, { kind: "value", value: "v" });
  assert.equal(c.state.settled, 1);
  assert.equal(c.sched.timers.size, 0);
  assert.equal(c.state.downstream?.aborted, false);
});

test("the budget runs from intake, not from the start of the read", async () => {
  const s = fakeScheduler();
  s.t = 4000;
  const c = start({ startedAt: 1000 }, s);
  assert.deepEqual(s.sets, [7000]);
  s.advance(6999);
  await tick();
  assert.equal(c.state.result, undefined);
  s.advance(1);
  assert.deepEqual(await c.p, { kind: "expired" });
});

test("expiry aborts downstream, keeps the work counted until it stops and drops the late value", async () => {
  const c = start();
  c.sched.advance(10000);
  assert.deepEqual(await c.p, { kind: "expired" });
  assert.equal(c.state.downstream?.aborted, true);
  // An ignored abort: the read is still live, so its capacity is not returned yet.
  assert.equal(c.state.settled, 0);
  c.d.resolve("late");
  await tick();
  assert.equal(c.state.settled, 1);
  assert.deepEqual(c.state.result, { kind: "expired" });
});

test("a late rejection after expiry is consumed", async () => {
  const c = start();
  c.sched.advance(10000);
  await c.p;
  c.d.reject(new Error("late /home/secret"));
  await tick();
  assert.equal(c.state.settled, 1);
  assert.deepEqual(c.state.result, { kind: "expired" });
});

test("elapsed time ties: settling at exactly the budget is expired, one millisecond earlier is not", async () => {
  const tie = start();
  tie.sched.t = 10000;
  tie.d.resolve("v");
  assert.deepEqual(await tie.p, { kind: "expired" });
  assert.equal(tie.state.settled, 1);

  const early = start();
  early.sched.t = 9999;
  early.d.resolve("v");
  assert.deepEqual(await early.p, { kind: "value", value: "v" });
});

test("a timer delivered early is re-armed for what is left and never expires the call", async () => {
  const c = start();
  c.sched.t = 9000.4;
  c.sched.fireEarly();
  await tick();
  assert.equal(c.state.result, undefined);
  assert.deepEqual(c.sched.sets, [10000, 1000]);
  c.sched.advance(1000);
  assert.deepEqual(await c.p, { kind: "expired" });
});

test("a budget already spent at the start runs nothing", async () => {
  const s = fakeScheduler();
  s.t = 10000;
  const c = start({ startedAt: 0 }, s);
  assert.deepEqual(await c.p, { kind: "expired" });
  assert.equal(c.state.runs, 0);
  assert.equal(c.state.settled, 1);
  assert.deepEqual(s.sets, []);
});

test("an unreadable clock runs nothing", async () => {
  const s = fakeScheduler();
  s.t = Number.NaN;
  const c = start({ startedAt: 0 }, s);
  assert.deepEqual(await c.p, { kind: "expired" });
  assert.equal(c.state.runs, 0);
});

test("a signal aborted before the start runs nothing and sets no timer", async () => {
  const ctl = new AbortController();
  ctl.abort();
  const c = start({ signal: ctl.signal });
  assert.deepEqual(await c.p, { kind: "cancelled" });
  assert.equal(c.state.runs, 0);
  assert.equal(c.state.settled, 1);
  assert.deepEqual(c.sched.sets, []);
});

test("cancellation during the read decides at once, aborts downstream and waits for the read to stop", async () => {
  const ctl = new AbortController();
  const c = start({ signal: ctl.signal });
  ctl.abort();
  assert.deepEqual(await c.p, { kind: "cancelled" });
  assert.equal(c.state.downstream?.aborted, true);
  assert.equal(c.sched.timers.size, 0);
  assert.equal(c.state.settled, 0);
  c.d.resolve({ kind: "cancelled" });
  await tick();
  assert.equal(c.state.settled, 1);
});

test("the caller's signal is never handed downstream", () => {
  const ctl = new AbortController();
  const c = start({ signal: ctl.signal });
  assert.notEqual(c.state.downstream, ctl.signal);
  assert.ok(c.state.downstream instanceof AbortSignal);
  // Expiry does not abort the caller's signal, so the SDK cannot mistake it for cancellation.
  c.sched.advance(10000);
  assert.equal(ctl.signal.aborted, false);
  assert.equal(c.state.downstream?.aborted, true);
});

test("an earlier listener cannot hide the abort", async () => {
  const ctl = new AbortController();
  ctl.signal.addEventListener("abort", (e) => e.stopImmediatePropagation());
  const c = start({ signal: ctl.signal });
  ctl.abort();
  assert.deepEqual(await c.p, { kind: "cancelled" });
});

test("cancellation wins over an elapsed deadline when both hold at the decision", async () => {
  const ctl = new AbortController();
  ctl.signal.addEventListener("abort", (e) => e.stopImmediatePropagation());
  const c = start({ signal: ctl.signal });
  c.sched.t = 20000;
  ctl.abort();
  c.d.resolve("v");
  assert.deepEqual(await c.p, { kind: "cancelled" });
});

test("a cancellation after the decision is inert", async () => {
  const ctl = new AbortController();
  const c = start({ signal: ctl.signal });
  c.d.resolve("v");
  assert.deepEqual(await c.p, { kind: "value", value: "v" });
  ctl.abort();
  await tick();
  assert.deepEqual(c.state.result, { kind: "value", value: "v" });
  assert.equal(c.state.downstream?.aborted, false);
  assert.equal(c.state.settled, 1);
});

test("a read that throws or rejects is reported as rejected, with nothing of the error", async () => {
  const thrown = start({ run: () => { throw new Error("boom /home/secret"); } });
  assert.deepEqual(await thrown.p, { kind: "rejected" });
  assert.equal(thrown.state.settled, 1);
  assert.equal(thrown.sched.timers.size, 0);

  const rejects = start({ run: () => Promise.reject(new Error("boom")) });
  assert.deepEqual(await rejects.p, { kind: "rejected" });
  assert.equal(rejects.state.settled, 1);

  const sync = start({ run: () => "plain" });
  assert.deepEqual(await sync.p, { kind: "value", value: "plain" });
});

test("onSettled runs exactly once on every path", async () => {
  const paths = [
    async () => { const c = start(); c.d.resolve(1); await c.p; await tick(); return c; },
    async () => { const c = start(); c.d.reject(1); await c.p; await tick(); return c; },
    async () => { const c = start(); c.sched.advance(10000); await c.p; c.d.resolve(1); await tick(); c.sched.advance(10000); return c; },
    async () => { const k = new AbortController(); const c = start({ signal: k.signal }); k.abort(); await c.p; c.d.reject(1); await tick(); return c; },
  ];
  for (const path of paths) assert.equal((await path()).state.settled, 1);
});

test("post-settlement work that outlasts the budget is still expired", async () => {
  // Code that blocks the event loop cannot be interrupted; its late result is classified by elapsed time.
  const s = fakeScheduler();
  const c = start({ run: () => { s.t = 15000; return "blocked"; } }, s);
  assert.deepEqual(await c.p, { kind: "expired" });
  assert.equal(c.state.settled, 1);
});

// ---- Review FIX 4: scheduler faults ----

type Fault = { set?: boolean; clear?: boolean; now?: (n: number) => boolean; settled?: boolean; admit?: "throw" | "refuse" | "ok" };

// A supervised call over a scheduler that can be made to fault. Results are read from state, never awaited blind,
// so a call that never decides shows up as an undefined result and not as a hung test.
function probe(fault: Fault, over: { signal?: AbortSignal; t?: number } = {}) {
  const sched = fakeScheduler();
  if (over.t !== undefined) sched.t = over.t;
  const d = deferred();
  const state = {
    sched, d, fault, nows: 0, runs: 0, admits: 0, settled: [] as (Supervised | undefined)[], order: [] as string[],
    downstream: undefined as AbortSignal | undefined, result: undefined as Supervised | undefined,
  };
  const scheduler = {
    now: (): number => { state.nows++; if (state.fault.now?.(state.nows) === true) throw new Error("clock /home/secret"); return sched.t; },
    set: (fn: () => void, ms: number): unknown => { if (state.fault.set === true) throw new Error("set /home/secret"); return sched.set(fn, ms); },
    clear: (id: unknown): void => { sched.clear(id); if (state.fault.clear === true) throw new Error("clear /home/secret"); },
  };
  const options: Parameters<typeof supervise>[0] = {
    scheduler, startedAt: 0, budgetMs: 10000, signal: over.signal,
    run: (down) => { state.runs++; state.order.push("run"); state.downstream = down; return d.promise; },
    onSettled: (settled?: Supervised) => {
      state.settled.push(settled);
      state.order.push("settled");
      if (state.fault.settled === true) throw new Error("hook /home/secret");
    },
    ...(fault.admit === undefined ? {} : {
      admit: () => {
        state.admits++;
        state.order.push("admit");
        if (fault.admit === "throw") throw new Error("admit /home/secret");
        return fault.admit === "ok";
      },
    }),
  };
  void supervise(options).then((r) => { state.result = r; state.order.push("decided"); });
  return state;
}

// Unhandled rejections surface after the microtask queue drains, so one macrotask turn is needed to see them.
async function unhandled(body: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onRejection = (e: unknown): void => { seen.push(e); };
  process.on("unhandledRejection", onRejection);
  try {
    await body();
    await tick();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", onRejection);
  }
  return seen;
}

test("review FIX 4: a scheduler that cannot set a timer fails once, runs nothing and returns the capacity", async () => {
  const seen = await unhandled(async () => {
    const c = probe({ set: true, admit: "ok" });
    await tick();
    assert.deepEqual(c.result, { kind: "failed" });
    assert.equal(c.runs, 0);
    // No work started, so nothing was admitted or charged and the capacity came back exactly once.
    assert.equal(c.admits, 0);
    assert.deepEqual(c.settled, [undefined]);
    assert.equal(c.sched.timers.size, 0);
  });
  assert.deepEqual(seen, []);
});

test("review FIX 4: a clock that throws at the start fails once and runs nothing", async () => {
  const seen = await unhandled(async () => {
    const c = probe({ now: () => true, admit: "ok" });
    await tick();
    assert.deepEqual(c.result, { kind: "failed" });
    assert.equal(c.runs + c.admits, 0);
    assert.deepEqual(c.settled, [undefined]);
    assert.deepEqual(c.sched.sets, []);
  });
  assert.deepEqual(seen, []);
});

test("review FIX 4: a timer that cannot be cleared still decides once and leaves no unhandled rejection", async () => {
  // The reviewer's case: immediate success with clear() throwing. Before the correction the call stayed pending.
  const seen = await unhandled(async () => {
    const c = probe({ clear: true });
    c.d.resolve("v");
    await tick();
    assert.deepEqual(c.result, { kind: "failed" });
    assert.deepEqual(c.settled, [{ kind: "value", value: "v" }]);
    // The timer was still asked to stop, and its saved wake-up is inert.
    assert.equal(c.sched.clears, 1);
    c.sched.t = 10000;
    c.sched.fireEarly();
    await tick();
    assert.deepEqual(c.result, { kind: "failed" });
    assert.equal(c.settled.length, 1);
  });
  assert.deepEqual(seen, []);
});

test("review FIX 4: a clock that throws at settlement fails once with no unhandled rejection", async () => {
  const seen = await unhandled(async () => {
    // The first read is the start; the second is the settlement.
    const c = probe({ now: (n) => n === 2 });
    c.d.resolve("v");
    await tick();
    assert.deepEqual(c.result, { kind: "failed" });
    assert.equal(c.settled.length, 1);
    assert.equal(c.sched.timers.size, 0);
    const rejects = probe({ now: (n) => n === 2 });
    rejects.d.reject(new Error("boom"));
    await tick();
    assert.deepEqual(rejects.result, { kind: "failed" });
  });
  assert.deepEqual(seen, []);
});

test("a fault at a timer wake-up fails once, aborts downstream and keeps capacity until the read stops", async () => {
  const seen = await unhandled(async () => {
    const clock = probe({ now: (n) => n === 2 });
    clock.sched.fireEarly();
    await tick();
    assert.deepEqual(clock.result, { kind: "failed" });
    assert.equal(clock.downstream?.aborted, true);
    // The read is still live: its capacity is not handed out until it stops.
    assert.deepEqual(clock.settled, []);
    clock.d.resolve("late");
    await tick();
    assert.deepEqual(clock.settled, [{ kind: "value", value: "late" }]);
    assert.deepEqual(clock.result, { kind: "failed" });

    // An early wake-up that cannot re-arm.
    const rearm = probe({});
    rearm.sched.t = 5000;
    rearm.fault.set = true;
    rearm.sched.fireEarly();
    await tick();
    assert.deepEqual(rearm.result, { kind: "failed" });
    assert.equal(rearm.downstream?.aborted, true);
    assert.deepEqual(rearm.settled, []);
    rearm.d.reject(new Error("late"));
    await tick();
    assert.deepEqual(rearm.settled, [{ kind: "rejected" }]);
  });
  assert.deepEqual(seen, []);
});

test("a settlement hook that throws cannot strand the call or change its outcome", async () => {
  const seen = await unhandled(async () => {
    const c = probe({ settled: true });
    c.d.resolve("v");
    await tick();
    assert.deepEqual(c.result, { kind: "value", value: "v" });
    assert.equal(c.settled.length, 1);
    assert.equal(c.sched.timers.size, 0);
    const never = probe({ settled: true }, { t: 10000 });
    await tick();
    assert.deepEqual(never.result, { kind: "expired" });
    assert.equal(never.settled.length, 1);
  });
  assert.deepEqual(seen, []);
});

test("cancellation stays suppressed through a scheduler fault", async () => {
  const seen = await unhandled(async () => {
    // Cleanup faults while cancelling.
    const k = new AbortController();
    const c = probe({ clear: true }, { signal: k.signal });
    k.abort();
    await tick();
    assert.deepEqual(c.result, { kind: "cancelled" });
    assert.equal(c.downstream?.aborted, true);
    // The clock faults at a settlement that follows the abort.
    const k2 = new AbortController();
    k2.signal.addEventListener("abort", (e) => e.stopImmediatePropagation());
    const c2 = probe({ now: (n) => n >= 2 }, { signal: k2.signal });
    k2.abort();
    c2.d.resolve("v");
    await tick();
    assert.deepEqual(c2.result, { kind: "cancelled" });
  });
  assert.deepEqual(seen, []);
});

test("a healthy scheduler is unchanged: value, rejection, expiry and cancellation clean up exactly once", async () => {
  const seen = await unhandled(async () => {
    const value = probe({});
    value.d.resolve("v");
    await tick();
    assert.deepEqual(value.result, { kind: "value", value: "v" });
    assert.equal(value.sched.clears, 1);
    assert.equal(value.sched.timers.size, 0);
    const expiry = probe({});
    expiry.sched.advance(10000);
    await tick();
    assert.deepEqual(expiry.result, { kind: "expired" });
    assert.equal(expiry.sched.timers.size, 0);
    expiry.d.resolve("late");
    await tick();
    assert.deepEqual(expiry.settled, [{ kind: "value", value: "late" }]);
  });
  assert.deepEqual(seen, []);
});

// ---- Review FIX 5: admission at dispatch, settlement before release ----

test("review FIX 5: the admit hook runs once, after the budget check and immediately before the read", async () => {
  const c = probe({ admit: "ok" });
  assert.deepEqual(c.order, ["admit", "run"]);
  assert.deepEqual(c.sched.sets, [10000]);
  c.d.resolve("v");
  await tick();
  assert.deepEqual(c.result, { kind: "value", value: "v" });
  assert.equal(c.admits, 1);
});

test("review FIX 5: a refused read is not dispatched and leaves no timer", async () => {
  const c = probe({ admit: "refuse" });
  await tick();
  assert.deepEqual(c.result, { kind: "refused" });
  assert.equal(c.runs, 0);
  assert.deepEqual(c.settled, [undefined]);
  assert.equal(c.sched.timers.size, 0);
  assert.equal(c.downstream, undefined);
});

test("review FIX 5: an elapsed budget and a cancellation are decided before admission, so they charge nothing", async () => {
  for (const admit of ["ok", "refuse", "throw"] as const) {
    const expired = probe({ admit }, { t: 10000 });
    await tick();
    assert.deepEqual(expired.result, { kind: "expired" }, admit);
    assert.equal(expired.admits + expired.runs, 0);
    const k = new AbortController();
    k.abort();
    const cancelled = probe({ admit }, { signal: k.signal });
    await tick();
    assert.deepEqual(cancelled.result, { kind: "cancelled" }, admit);
    assert.equal(cancelled.admits + cancelled.runs, 0);
  }
  const thrown = probe({ admit: "throw" });
  await tick();
  assert.deepEqual(thrown.result, { kind: "failed" });
  assert.equal(thrown.runs, 0);
  assert.deepEqual(thrown.settled, [undefined]);
  assert.equal(thrown.sched.timers.size, 0);
});

test("review FIX 5: the settlement hook sees the settled value before the call is decided", async () => {
  const c = probe({});
  c.d.resolve({ kind: "transport", failure: "rate_limited", retryable: true });
  await tick();
  assert.deepEqual(c.order, ["run", "settled", "decided"]);
  assert.deepEqual(c.settled, [{ kind: "value", value: { kind: "transport", failure: "rate_limited", retryable: true } }]);
  const r = probe({});
  r.d.reject(new Error("boom /home/secret"));
  await tick();
  assert.deepEqual(r.settled, [{ kind: "rejected" }]);
  assert.equal(JSON.stringify([r.settled, r.result]).includes("secret"), false);
});

test("a clock fault never shortens or skips a cooldown", () => {
  const s = fakeScheduler();
  let broken = false;
  const a = createAdmission({ now: () => { if (broken) throw new Error("clock"); return s.t; } });
  broken = true;
  assert.doesNotThrow(() => a.cooldown(LIMITS.defaultCooldownMs));
  broken = false;
  s.t = 10 * LIMITS.defaultCooldownMs;
  assert.equal(a.admitRead(), false);
});

// ---- Delta corrections: dispatch sample, reentrant timers, finite recovery, retention ----

// One supervised call over a scheduler whose set and clear can act before they return.
function reentrantCall(over: { signal?: AbortSignal; admit?: (now: number) => boolean; onSet?: (n: number, wake: () => void) => void; clearThrows?: boolean; now?: (n: number) => number }) {
  const timers = new Map<number, () => void>();
  const d = deferred();
  const state = { timers, d, sets: 0, nows: 0, clears: [] as unknown[], runs: 0, settled: 0, result: undefined as Supervised | undefined };
  const options: Parameters<typeof supervise>[0] = {
    scheduler: {
      now: () => { state.nows++; return over.now?.(state.nows) ?? 0; },
      set: (fn) => { const id = ++state.sets; timers.set(id, fn); over.onSet?.(id, fn); return id; },
      clear: (id) => { state.clears.push(id); if (over.clearThrows === true) throw new Error("clear /home/secret"); timers.delete(id as number); },
    },
    startedAt: 0, budgetMs: 10000, signal: over.signal,
    run: () => { state.runs++; return d.promise; },
    onSettled: () => { state.settled++; },
    ...(over.admit === undefined ? {} : { admit: over.admit }),
  };
  void supervise(options).then((r) => { state.result = r; });
  return state;
}

test("delta FIX 5: the admit hook is given the clock sample that was judged, and is not asked on a spent one", async () => {
  for (const [at, kind, runs] of [[9999, undefined, 1], [10000, "expired", 0], [Number.NaN, "expired", 0]] as const) {
    const given: number[] = [];
    const c = reentrantCall({ now: (n) => (n === 1 ? 0 : at), admit: (now) => { given.push(now); return true; } });
    await tick();
    assert.equal(c.result?.kind, kind, String(at));
    assert.equal(c.runs, runs, String(at));
    assert.deepEqual(given, runs === 1 ? [at] : [], String(at));
    assert.equal(c.settled, 1 - runs, String(at));
    assert.equal(c.timers.size, runs, String(at));
  }
});

test("delta FIX 4: a cancellation inside the admit hook runs nothing and is never a refusal", async () => {
  for (const answer of [true, false]) {
    const k = new AbortController();
    const c = reentrantCall({ signal: k.signal, admit: () => { k.abort(); return answer; } });
    await tick();
    assert.deepEqual(c.result, { kind: "cancelled" });
    assert.deepEqual([c.runs, c.settled, c.timers.size], [0, 1, 0]);
  }
});

test("delta FIX 4: a timer that wakes inside set leaves exactly one live handle", async () => {
  // The first set delivers its wake-up before returning, so the re-armed handle is the live one.
  const c = reentrantCall({ onSet: (n, wake) => { if (n === 1) wake(); } });
  assert.deepEqual([...c.timers.keys()], [2]);
  c.d.resolve("v");
  await tick();
  assert.deepEqual(c.result, { kind: "value", value: "v" });
  assert.equal(c.timers.size, 0);
});

test("delta FIX 5: a supplied sample is used as it is, without another clock read; an unusable one admits nothing", () => {
  let nows = 0;
  const a = createAdmission({ now: () => { nows++; return 0; } });
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 60, "5" as unknown as number]) assert.equal(a.admitRead(bad), false, String(bad));
  for (let i = 0; i < 30; i++) assert.equal(a.admitRead(1000.5), true);
  assert.equal(a.admitRead(1000.5), false);
  // Fractional monotonic readings are ordinary: two seconds later one token is back.
  assert.equal(a.admitRead(3000.25), false);
  assert.equal(a.admitRead(3000.5), true);
  assert.equal(nows, 0);
});

test("delta decision A: a cooldown recorded on an unreadable clock starts at the first readable sample and ends", () => {
  const unreadable: (() => number)[] = [
    () => { throw new Error("clock"); }, () => Number.NaN, () => Number.POSITIVE_INFINITY, () => Number.NEGATIVE_INFINITY, () => 1e300,
  ];
  for (const broken of unreadable) {
    for (const first of [0, 0.5, 1, 600000, 86400000]) {
      let now = broken;
      const a = createAdmission({ now: () => now() });
      a.cooldown(LIMITS.defaultCooldownMs);
      // Nothing is admitted while the clock cannot be read.
      let admitted = false;
      try { admitted = a.admitRead(); } catch { /* the reading itself failed */ }
      assert.equal(admitted, false);
      const at = (t: number): boolean => { now = () => t; return a.admitRead(); };
      assert.equal(at(first), false);
      assert.equal(at(first + 59999.75), false);
      assert.equal(at(first + 60000), true);
    }
  }
});

test("delta decision A: a pending cooldown never shortens a stricter end, and the longest pending span wins", () => {
  const fixture = () => {
    const c = { t: 0, broken: false };
    const a = createAdmission({ now: () => { if (c.broken) throw new Error("clock"); return c.t; } });
    return { c, a, at: (t: number): boolean => { c.broken = false; c.t = t; return a.admitRead(); } };
  };
  // A stricter end recorded before the fault survives it.
  const strict = fixture();
  strict.a.cooldown(190000);
  strict.c.broken = true;
  strict.a.cooldown(60000);
  assert.equal(strict.at(1000), false);
  assert.equal(strict.at(189999), false);
  assert.equal(strict.at(190000), true);
  // Two faulted replies: the longer span counts, once.
  const two = fixture();
  two.c.broken = true;
  two.a.cooldown(90000);
  two.a.cooldown(60000);
  assert.equal(two.at(10), false);
  assert.equal(two.at(90009), false);
  assert.equal(two.at(90010), true);
  // A later readable reply is itself the first sample, and extends from there.
  const later = fixture();
  later.c.broken = true;
  later.a.cooldown(90000);
  later.c.broken = false;
  later.c.t = 5000;
  later.a.cooldown(60000);
  assert.equal(later.at(94999), false);
  assert.equal(later.at(95000), true);
  // Once served, a pending span does not come back.
  assert.equal(later.at(95001), true);
});

test("delta decision B: a timer that was never released keeps nothing of a decided call", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const refs: Record<string, WeakRef<object>> = {};
  const d = deferred();
  const saved: (() => void)[] = [];
  let settledCount = 0;
  // The hook outlives the call by design, so it is made outside the caller's frame.
  const onSettled = (): void => { settledCount++; };
  await (async () => {
    const k = new AbortController();
    const request = { payload: new Uint8Array(1 << 16) };
    const run = (): unknown => (request.payload.length > 0 ? d.promise : null);
    refs.signal = new WeakRef(k.signal);
    refs.request = new WeakRef(request);
    refs.run = new WeakRef(run);
    const p = supervise({
      scheduler: { now: () => 0, set: (fn) => { saved.push(fn); return 1; }, clear: () => { throw new Error("clear"); } },
      startedAt: 0, budgetMs: 10000, signal: k.signal, run, onSettled,
    });
    k.abort(request);
    assert.deepEqual(await p, { kind: "cancelled" });
  })();
  for (let i = 0; i < 10; i++) { await new Promise((resolve) => setImmediate(resolve)); gc(); }
  assert.deepEqual(Object.keys(refs).filter((name) => refs[name]?.deref() !== undefined), []);
  // The saved wake-up is inert, and the work is still accounted for until it stops.
  for (const wake of saved) wake();
  assert.equal(settledCount, 0);
  d.reject(new Error("late"));
  await tick();
  assert.equal(settledCount, 1);
});
