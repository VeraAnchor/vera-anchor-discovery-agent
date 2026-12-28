// The resolution handle store by itself (05 rows 43, 45, 47, 49, 50). Offline: an injected clock and an injected,
// deterministic source of bytes. What a handle is used for is tested in observation.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandleStore, ENTRY_OVERHEAD_BYTES, retainedBytes } from "../src/handles.ts";
import type { HandleLimits, HandleStore, ResolutionSnapshot } from "../src/handles.ts";
import { conforms, HANDLE_LIMITS, HANDLE_PATTERN, HANDLE_RANDOM_BYTES } from "../src/schemas.ts";

const V = "1a111111-2222-4333-8444-55555555555f";
const TTL = 300000;

const snapshot = (over: Partial<ResolutionSnapshot> = {}): ResolutionSnapshot => ({
  profile: { schemaVersion: "va.evidence-mcp.result.v2", mode: "publication_observation", verifier: "0.5.1" },
  receivedAt: "2026-12-21T00:00:00.000Z",
  ref: { type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V },
  datasetId: "0d000000-0000-4000-8000-00000000000d", version: 1, datasetFingerprint: "a".repeat(128), manifestHash: null,
  publication: { network: "testnet", entityKind: "dataset_version", entityId: V, topicId: "0.0.123", sequenceNumber: 7, messageId: "7@0.0.123", transactionId: null },
  ...over,
});

// A counter spread over 32 bytes: every call differs, and the same seed gives the same sequence.
function counterBytes(seed = 1) {
  let n = 0;
  const source = (size: number): Uint8Array => {
    n++;
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[i] = (seed * 31 + n * (i + 7) + (n >> 8) * 13) & 255;
    return out;
  };
  return Object.assign(source, { calls: () => n });
}

function rig(limits?: HandleLimits, seed = 1) {
  const clock = { t: 0, broken: false, value: null as number | null };
  const random = counterBytes(seed);
  const store = createHandleStore({
    now: () => { if (clock.broken) throw new Error("clock"); return clock.value ?? clock.t; },
    randomBytes: random,
  }, limits);
  return { clock, random, store };
}
const issued = (store: HandleStore, s: ResolutionSnapshot = snapshot()): string => {
  const h = store.issue(s);
  assert.ok(h !== null);
  return h;
};
const isMiss = (store: HandleStore, handle: string): void => { assert.equal(store.acquire(handle), null); };
function isHit(store: HandleStore, handle: string): ResolutionSnapshot {
  const lease = store.acquire(handle);
  assert.ok(lease !== null);
  assert.equal(lease.live(), true);
  lease.release();
  return lease.snapshot;
}

test("the contract's bounds: five minutes, 256 entries, 16 MiB, and 256 of the largest snapshots fit well inside", () => {
  assert.deepEqual(HANDLE_LIMITS, { ttlMs: 300000, maxEntries: 256, maxBytes: 16 * 1024 * 1024 });
  assert.equal(Object.isFrozen(HANDLE_LIMITS), true);
  const largest = snapshot({
    ref: { type: "dataset", network: "mainnet", datasetKey: "k".repeat(256), datasetVersionId: V }, version: 2147483647, manifestHash: "b".repeat(128),
    publication: { network: "mainnet", entityKind: "dataset_version", entityId: V, topicId: `0.0.${"9".repeat(60)}`, sequenceNumber: Number.MAX_SAFE_INTEGER, messageId: `${Number.MAX_SAFE_INTEGER}@0.0.${"9".repeat(60)}`, transactionId: "0".repeat(256) },
  });
  const one = retainedBytes("A".repeat(43), largest);
  assert.ok(one > ENTRY_OVERHEAD_BYTES && one < 8192, String(one));
  assert.ok(one * HANDLE_LIMITS.maxEntries < HANDLE_LIMITS.maxBytes / 4);
});

test("a handle is 43 base64url characters from exactly 32 injected bytes, and names a frozen copy of the snapshot", () => {
  const r = rig();
  const given = snapshot();
  const h = issued(r.store, given);
  assert.equal(conforms({ type: "string", pattern: HANDLE_PATTERN }, h), true);
  assert.equal(Buffer.from(h, "base64url").length, HANDLE_RANDOM_BYTES);
  assert.equal(Buffer.from(h, "base64url").toString("base64url"), h);
  assert.equal(r.random.calls(), 1);
  const kept = isHit(r.store, h);
  assert.deepEqual(kept, given);
  // A copy: not the caller's object at any level, and frozen at every level.
  assert.notEqual(kept, given);
  assert.notEqual(kept.ref, given.ref);
  assert.notEqual(kept.publication, given.publication);
  for (const o of [kept, kept.profile, kept.ref, kept.publication]) assert.equal(Object.isFrozen(o), true);
  assert.throws(() => { (kept.publication as { topicId: string }).topicId = "0.0.999"; }, TypeError);
  // What the caller does to its own object afterwards reaches nothing.
  (given.publication as { topicId: string; sequenceNumber: number }).topicId = "0.0.999";
  (given.ref as { datasetVersionId: string }).datasetVersionId = "2b222222-2222-4333-8444-55555555555f";
  (given as { receivedAt: string }).receivedAt = "2099-01-01T00:00:00.000Z";
  assert.deepEqual(isHit(r.store, h), snapshot());
  // The same snapshot object every time, and nothing but the snapshot.
  assert.equal(isHit(r.store, h), kept);
  assert.deepEqual(Object.keys(r.store.acquire(h) ?? {}).sort(), ["live", "release", "snapshot"]);
});

test("every handle differs, and two resolutions of one key keep their own snapshots", () => {
  const r = rig();
  const a = issued(r.store, snapshot());
  const b = issued(r.store, snapshot({ publication: { ...snapshot().publication, topicId: "0.0.456", sequenceNumber: 9, messageId: "9@0.0.456" } }));
  assert.notEqual(a, b);
  assert.equal(isHit(r.store, a).publication.topicId, "0.0.123");
  assert.equal(isHit(r.store, b).publication.topicId, "0.0.456");
  const many = new Set([a, b]);
  for (let i = 0; i < 200; i++) many.add(issued(r.store));
  assert.equal(many.size, 202);
});

test("row 47: the lifetime is absolute from issuance: valid one millisecond before five minutes, gone at five minutes", () => {
  const r = rig();
  r.clock.t = 1000;
  const h = issued(r.store);
  r.clock.t = 1000 + TTL - 1;
  isHit(r.store, h);
  // Use does not extend it: used at the last moment, it is still gone at the same instant.
  for (let i = 0; i < 5; i++) isHit(r.store, h);
  r.clock.t = 1000 + TTL;
  isMiss(r.store, h);
  assert.deepEqual(r.store.stats(), { entries: 0, held: 0, bytes: 0, closed: false });
  // And one issued then is counted from then.
  const next = issued(r.store);
  r.clock.t = 1000 + TTL + TTL - 1;
  isHit(r.store, next);
  r.clock.t += 1;
  isMiss(r.store, next);
});

test("row 47: a clock that runs back neither revives an expired handle nor lengthens a live one", () => {
  const r = rig();
  r.clock.t = 5000;
  const h = issued(r.store);
  r.clock.t = 5000 + TTL;
  isMiss(r.store, h);
  for (const back of [5000 + TTL - 1, 5000, 0, -1e9]) {
    r.clock.t = back;
    isMiss(r.store, h);
  }
  // A live handle: time already seen is not given back.
  r.clock.t = 5000 + TTL;
  const live = issued(r.store);
  r.clock.t = 5000 + TTL + 200000;
  isHit(r.store, live);
  r.clock.t = 0;
  isHit(r.store, live);
  // Issued while the clock reads earlier: still counted from the latest time seen, never from the earlier reading.
  const during = issued(r.store);
  r.clock.t = 5000 + TTL + 200000 + TTL - 1;
  isHit(r.store, during);
  isMiss(r.store, live);
  r.clock.t += 1;
  isMiss(r.store, during);
  assert.equal(r.store.stats().entries, 0);
});

test("a clock that cannot be read validates nothing and issues nothing, and does not destroy what is valid", () => {
  const r = rig();
  const h = issued(r.store);
  const lease = r.store.acquire(h);
  assert.ok(lease !== null);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER * 2, "1" as unknown as number]) {
    r.clock.value = bad;
    isMiss(r.store, h);
    assert.equal(r.store.issue(snapshot()), null);
    assert.equal(lease.live(), false);
  }
  r.clock.value = null;
  r.clock.broken = true;
  isMiss(r.store, h);
  assert.equal(r.store.issue(snapshot()), null);
  assert.equal(lease.live(), false);
  r.clock.broken = false;
  assert.equal(lease.live(), true);
  lease.release();
  isHit(r.store, h);
});

test("row 45: unknown, altered, truncated and wrong-kind text all miss alike, and a miss changes nothing", () => {
  const r = rig();
  const h = issued(r.store);
  const before = r.store.stats();
  const flipped = `${h.slice(0, 10)}${h[10] === "A" ? "B" : "A"}${h.slice(11)}`;
  for (const guess of [flipped, h.slice(0, 42), `${h}A`, h.toLowerCase() === h ? h.toUpperCase() : h.toLowerCase(), "A".repeat(43), "", "__proto__", "constructor", 7 as unknown as string, null as unknown as string]) {
    assert.equal(r.store.acquire(guess), null, String(guess));
  }
  assert.deepEqual(r.store.stats(), before);
  isHit(r.store, h);
});

test("rows 47, 49: another instance and a restarted one know nothing of a handle, even with the same bytes to draw from", () => {
  const a = rig(undefined, 1);
  const b = rig(undefined, 2);
  const h = issued(a.store);
  isMiss(b.store, h);
  issued(b.store);
  isMiss(b.store, h);
  // A new store on the same source of bytes, as after a restart: the old handle names nothing until that store issues
  // its own, and what it issues is its own snapshot.
  const again = rig(undefined, 1);
  isMiss(again.store, h);
  const other = snapshot({ publication: { ...snapshot().publication, topicId: "0.0.777", sequenceNumber: 3, messageId: "3@0.0.777" } });
  assert.equal(issued(again.store, other), h);
  assert.equal(isHit(again.store, h).publication.topicId, "0.0.777");
  assert.equal(isHit(a.store, h).publication.topicId, "0.0.123");
});

test("row 50: at most 256 handles: the 257th evicts the oldest, and an evicted handle is a miss for good", () => {
  const r = rig();
  const handles: string[] = [];
  for (let i = 0; i < 256; i++) { handles.push(issued(r.store)); assert.equal(r.store.stats().entries, i + 1); }
  const each = r.store.stats().bytes / 256;
  assert.equal(each, retainedBytes(handles[0] as string, snapshot()));
  for (let i = 0; i < 300; i++) {
    handles.push(issued(r.store));
    assert.deepEqual(r.store.stats(), { entries: 256, held: 0, bytes: 256 * each, closed: false });
  }
  for (const old of handles.slice(0, 300)) isMiss(r.store, old);
  for (const kept of handles.slice(300)) isHit(r.store, kept);
  assert.equal(new Set(handles).size, handles.length);
});

test("row 50: the byte bound evicts oldest first, refuses what can never fit, and the count returns to zero", () => {
  const size = retainedBytes("A".repeat(43), snapshot());
  const r = rig({ ttlMs: TTL, maxEntries: 100, maxBytes: size * 3 + 10 });
  const [a, b, c] = [issued(r.store), issued(r.store), issued(r.store)];
  assert.deepEqual(r.store.stats(), { entries: 3, held: 0, bytes: size * 3, closed: false });
  const d = issued(r.store);
  assert.deepEqual(r.store.stats(), { entries: 3, held: 0, bytes: size * 3, closed: false });
  isMiss(r.store, a);
  for (const h of [b, c, d]) isHit(r.store, h);
  // A larger snapshot takes the room of as many as it needs, and never more than the bound.
  const wide = snapshot({ ref: { ...snapshot().ref, datasetKey: "k".repeat(256) } });
  const wideSize = retainedBytes("A".repeat(43), wide);
  assert.ok(wideSize > size && wideSize < size * 2);
  const e = issued(r.store, wide);
  assert.deepEqual(r.store.stats(), { entries: 2, held: 0, bytes: size + wideSize, closed: false });
  isMiss(r.store, b);
  isMiss(r.store, c);
  isHit(r.store, d);
  assert.equal(isHit(r.store, e).ref.datasetKey.length, 256);
  // One that exceeds the bound by itself is refused, and evicts nothing on the way.
  const tiny = rig({ ttlMs: TTL, maxEntries: 100, maxBytes: size - 1 });
  assert.equal(tiny.store.issue(snapshot()), null);
  assert.deepEqual(tiny.store.stats(), { entries: 0, held: 0, bytes: 0, closed: false });
  const exact = rig({ ttlMs: TTL, maxEntries: 100, maxBytes: size });
  const only = issued(exact.store);
  issued(exact.store);
  isMiss(exact.store, only);
  assert.equal(exact.store.stats().bytes, size);
  // Recovery: everything expires, and the account is empty again.
  r.clock.t = TTL;
  isMiss(r.store, d);
  assert.deepEqual(r.store.stats(), { entries: 0, held: 0, bytes: 0, closed: false });
});

test("row 50: a snapshot a running observation holds stays counted after its handle is gone, and is never evicted to make room", () => {
  const size = retainedBytes("A".repeat(43), snapshot());
  const r = rig({ ttlMs: TTL, maxEntries: 2, maxBytes: size * 2 });
  const a = issued(r.store);
  const b = issued(r.store);
  const leaseA = r.store.acquire(a);
  const leaseB = r.store.acquire(b);
  assert.ok(leaseA !== null && leaseB !== null);
  // Both places are in use: a third is refused, and the refusal costs neither of them anything.
  assert.equal(r.store.issue(snapshot()), null);
  assert.deepEqual(r.store.stats(), { entries: 2, held: 0, bytes: size * 2, closed: false });
  assert.deepEqual([leaseA.live(), leaseB.live()], [true, true]);
  // One is given back: the next handle takes its place, although the other is the older one.
  leaseB.release();
  const c = issued(r.store);
  isMiss(r.store, b);
  assert.equal(leaseA.live(), true);
  assert.deepEqual(r.store.stats(), { entries: 2, held: 0, bytes: size * 2, closed: false });
  // Expiry takes the handle from a running observation, not the snapshot: it stays counted until it is given back.
  r.clock.t = TTL;
  assert.equal(leaseA.live(), false);
  for (const h of [a, c]) isMiss(r.store, h);
  assert.deepEqual(r.store.stats(), { entries: 0, held: 1, bytes: size, closed: false });
  assert.deepEqual(leaseA.snapshot, snapshot());
  // One place is left beside it, and stays one: the second new handle replaces the first.
  const d = issued(r.store);
  const e = issued(r.store);
  isMiss(r.store, d);
  isHit(r.store, e);
  assert.deepEqual(r.store.stats(), { entries: 1, held: 1, bytes: size * 2, closed: false });
  // Hold that one too: now everything counted is held, and nothing can be issued.
  const leaseE = r.store.acquire(e);
  assert.ok(leaseE !== null);
  r.store.revoke(e);
  assert.deepEqual(r.store.stats(), { entries: 0, held: 2, bytes: size * 2, closed: false });
  assert.equal(r.store.issue(snapshot()), null);
  // Given back, each exactly once however often it is said: the account is empty and the store issues again.
  for (const lease of [leaseA, leaseA, leaseE, leaseB, leaseE]) lease.release();
  assert.deepEqual(r.store.stats(), { entries: 0, held: 0, bytes: 0, closed: false });
  isHit(r.store, issued(r.store));
});

test("the overshoot a pinned snapshot allows is bounded by what is held, never by how often handles are issued", () => {
  const size = retainedBytes("A".repeat(43), snapshot());
  const r = rig({ ttlMs: TTL, maxEntries: 4, maxBytes: size * 4 });
  const leases = [];
  let peak = 0;
  for (let round = 0; round < 50; round++) {
    const h = r.store.issue(snapshot());
    if (h !== null && leases.length < 3) { const l = r.store.acquire(h); assert.ok(l !== null); leases.push(l); }
    const s = r.store.stats();
    peak = Math.max(peak, s.entries + s.held);
    assert.ok(s.entries + s.held <= 4 && s.bytes <= size * 4, JSON.stringify(s));
    assert.equal(s.bytes, (s.entries + s.held) * size);
  }
  assert.equal(peak, 4);
  for (const l of leases) l.release();
  r.clock.t = TTL * 2;
  assert.equal(r.store.issue(snapshot()) !== null, true);
  assert.deepEqual(r.store.stats(), { entries: 1, held: 0, bytes: size, closed: false });
});

test("row 50: each bound holds by itself: a held snapshot is an entry, and eviction that cannot make room evicts nothing", () => {
  // Entries alone, with bytes to spare: one place is held by a running observation, so only one handle fits beside it.
  const r = rig({ ttlMs: TTL, maxEntries: 2, maxBytes: 1 << 24 });
  const a = issued(r.store);
  const leaseA = r.store.acquire(a);
  assert.ok(leaseA !== null);
  r.store.revoke(a);
  const b = issued(r.store);
  const c = issued(r.store);
  isMiss(r.store, b);
  isHit(r.store, c);
  assert.deepEqual([r.store.stats().entries, r.store.stats().held], [1, 1]);
  leaseA.release();
  assert.deepEqual([r.store.stats().entries, r.store.stats().held], [1, 0]);

  // Bytes alone: a small snapshot in use, a small one that is free, and a large one that needs the room of both.
  const large = snapshot({ ref: { ...snapshot().ref, datasetKey: "k".repeat(64) } });
  const [small, big] = [retainedBytes("A".repeat(43), snapshot()), retainedBytes("A".repeat(43), large)];
  assert.ok(big > small);
  const q = rig({ ttlMs: TTL, maxEntries: 8, maxBytes: small + big - 1 });
  const used = issued(q.store);
  const free = issued(q.store);
  const lease = q.store.acquire(used);
  assert.ok(lease !== null);
  // Dropping the free one would not be enough, so it is not dropped.
  assert.equal(q.store.issue(large), null);
  isHit(q.store, free);
  assert.deepEqual(q.store.stats(), { entries: 2, held: 0, bytes: small * 2, closed: false });
  lease.release();
  // Now both can go, and the large one takes their place.
  isHit(q.store, issued(q.store, large));
  for (const h of [used, free]) isMiss(q.store, h);
  assert.deepEqual(q.store.stats(), { entries: 1, held: 0, bytes: big, closed: false });
});

test("a source of bytes that fails, is short, or repeats itself yields no handle and never a second name for one entry", () => {
  const make = (randomBytes: (n: number) => Uint8Array) => createHandleStore({ now: () => 0, randomBytes });
  assert.equal(make(() => { throw new Error("no entropy"); }).issue(snapshot()), null);
  assert.equal(make((n) => new Uint8Array(n - 1)).issue(snapshot()), null);
  assert.equal(make((n) => new Uint8Array(n + 1)).issue(snapshot()), null);
  assert.equal(make(() => [1, 2, 3] as unknown as Uint8Array).issue(snapshot()), null);
  let calls = 0;
  const stuck = make((n) => { calls++; return new Uint8Array(n).fill(9); });
  const first = stuck.issue(snapshot());
  assert.ok(first !== null);
  assert.equal(stuck.issue(snapshot({ version: 2 })), null);
  assert.equal(calls, 1 + 4);
  assert.equal(stuck.stats().entries, 1);
  assert.equal(stuck.acquire(first)?.snapshot.version, 1);
  // A name whose snapshot is still held is not given out again either.
  const size = retainedBytes(first, snapshot());
  let n = 0;
  const cycle = createHandleStore({ now: () => 0, randomBytes: (k) => new Uint8Array(k).fill(n++ % 2) }, { ttlMs: TTL, maxEntries: 3, maxBytes: size * 3 });
  const zero = cycle.issue(snapshot());
  assert.ok(zero !== null);
  const lease = cycle.acquire(zero);
  cycle.revoke(zero);
  assert.equal(cycle.stats().held, 1);
  const one = cycle.issue(snapshot({ version: 2 }));
  assert.ok(one !== null && one !== zero);
  // Next draw repeats `zero`, held; the one after repeats `one`, in use; and so on: refused.
  assert.equal(cycle.issue(snapshot({ version: 3 })), null);
  lease?.release();
  assert.equal(cycle.issue(snapshot({ version: 3 })), zero);
  assert.equal(cycle.acquire(zero)?.snapshot.version, 3);
});

test("revoke withdraws one handle; close ends the store: nothing resolves, nothing is issued, and it stays so", () => {
  const r = rig();
  const [a, b, c] = [issued(r.store), issued(r.store), issued(r.store)];
  r.store.revoke(a);
  r.store.revoke(a);
  r.store.revoke("A".repeat(43));
  isMiss(r.store, a);
  isHit(r.store, b);
  const lease = r.store.acquire(c);
  assert.ok(lease !== null);
  r.store.close();
  r.store.close();
  assert.equal(lease.live(), false);
  assert.equal(r.store.stats().closed, true);
  assert.deepEqual([r.store.stats().entries, r.store.stats().held], [0, 1]);
  for (const h of [a, b, c]) isMiss(r.store, h);
  assert.equal(r.store.issue(snapshot()), null);
  lease.release();
  assert.deepEqual(r.store.stats(), { entries: 0, held: 0, bytes: 0, closed: true });
  // Time, forwards or back, changes nothing afterwards.
  for (const t of [1, TTL, -TTL]) { r.clock.t = t; isMiss(r.store, b); assert.equal(r.store.issue(snapshot()), null); }
});

test("invalid construction is refused", () => {
  const ok = { now: () => 0, randomBytes: (n: number) => new Uint8Array(n) };
  for (const limits of [{ ttlMs: 0, maxEntries: 1, maxBytes: 1 }, { ttlMs: 1, maxEntries: 0, maxBytes: 1 }, { ttlMs: 1, maxEntries: 1.5, maxBytes: 1 }, { ttlMs: 1, maxEntries: 1, maxBytes: Number.POSITIVE_INFINITY }]) {
    assert.throws(() => createHandleStore(ok, limits), TypeError);
  }
  assert.throws(() => createHandleStore({ now: 0 as unknown as () => number, randomBytes: ok.randomBytes }), TypeError);
  assert.throws(() => createHandleStore({ now: ok.now, randomBytes: null as unknown as (n: number) => Uint8Array }), TypeError);
  assert.equal(Object.isFrozen(createHandleStore(ok)), true);
});
