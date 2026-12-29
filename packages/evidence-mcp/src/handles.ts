// Resolution handles (00:92, 05 rows 43-50). One store belongs to one core, and so to one server process and its one
// stdio session. Nothing here is persisted, shared between instances or read from a caller: a handle is an index into
// this store and carries no identity, authority or content of its own.
//
// A handle names one immutable snapshot of a resolution this instance validated. It is valid from issuance for a fixed
// time that nothing extends. The store never holds more than its two bounds, entries and bytes, counting also what a
// running observation still holds after its handle has gone. Time and randomness are injected.
import type { Network } from "./schemas.ts";
import { deepFreeze, HANDLE_LIMITS, HANDLE_RANDOM_BYTES } from "./schemas.ts";

// Exactly what an observation needs of one validated public resolution, as plain immutable values. No upstream reply,
// no title or other metadata, and no object a caller or the client has a reference to.
export interface ResolutionSnapshot {
  // What the snapshot was taken under. A handle is never used under another contract, mode or verifier (05 row 44).
  readonly profile: { readonly schemaVersion: string; readonly mode: string; readonly verifier: string };
  // When this server received Explorer's reply, on the injected UTC clock. Fixed for the life of the handle.
  readonly receivedAt: string;
  readonly ref: { readonly type: "dataset"; readonly network: Network; readonly datasetKey: string; readonly datasetVersionId: string };
  readonly datasetId: string;
  readonly version: number;
  readonly datasetFingerprint: string;
  readonly manifestHash: string | null;
  readonly publication: {
    readonly network: Network;
    readonly entityKind: "dataset_version";
    readonly entityId: string;
    readonly topicId: string;
    readonly sequenceNumber: number;
    readonly messageId: string;
    readonly transactionId: string | null;
  };
}

export interface HandleLimits {
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
}

export interface HandleStoreDeps {
  // Monotonic milliseconds. A reading below an earlier one is taken as the earlier one, so time never runs back here.
  readonly now: () => number;
  // `n` bytes from a cryptographically secure source. Tests inject a deterministic one.
  readonly randomBytes: (n: number) => Uint8Array;
}

// What one running observation holds. The snapshot stays charged to the store until release, whatever becomes of the handle.
export interface Lease {
  readonly snapshot: ResolutionSnapshot;
  // True while the handle still names this snapshot here: not expired by the clock now, evicted, revoked or closed.
  live(): boolean;
  // Idempotent.
  release(): void;
}

export interface HandleStats {
  // Handles that can be used.
  readonly entries: number;
  // Snapshots that no handle names any more and a running observation still holds.
  readonly held: number;
  // Charged bytes of both.
  readonly bytes: number;
  readonly closed: boolean;
}

export interface HandleStore {
  // A new handle for a copy of the snapshot, or null: closed, no usable clock or randomness, or no room that eviction
  // could make. Evicts the oldest handles that no observation is using. Never exceeds either bound.
  issue(snapshot: ResolutionSnapshot): string | null;
  // The snapshot a handle names, or null. Null has one meaning for every reason, and nothing is looked up elsewhere.
  acquire(handle: string): Lease | null;
  // Withdraws a handle nobody was given.
  revoke(handle: string): void;
  // Ends the store: every handle is gone and none is issued again.
  close(): void;
  stats(): HandleStats;
}

// A fixed charge for the entry itself, and two bytes for each UTF-16 unit of the handle and of the snapshot's JSON text:
// an upper estimate of what the strings and numbers occupy, computed the same way everywhere.
export const ENTRY_OVERHEAD_BYTES = 512;
export function retainedBytes(handle: string, snapshot: ResolutionSnapshot): number {
  return ENTRY_OVERHEAD_BYTES + 2 * (handle.length + JSON.stringify(snapshot).length);
}

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

// Unpadded base64url, written out so that this module needs nothing of a host.
function encode(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] as number;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += ALPHABET.charAt(a >> 2) + ALPHABET.charAt(((a & 3) << 4) | ((b ?? 0) >> 4));
    if (b !== undefined) out += ALPHABET.charAt(((b & 15) << 2) | ((c ?? 0) >> 6));
    if (c !== undefined) out += ALPHABET.charAt(c & 63);
  }
  return out;
}

interface Entry {
  readonly snapshot: ResolutionSnapshot;
  readonly bytes: number;
  readonly expiresAt: number;
  // Running observations that hold the snapshot.
  pins: number;
  // False once the handle no longer names it.
  attached: boolean;
}

const isBound = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

// The limits parameter is a test boundary: the composition passes none, and the contract's values apply.
export function createHandleStore(deps: HandleStoreDeps, limits: HandleLimits = HANDLE_LIMITS): HandleStore {
  const { ttlMs, maxEntries, maxBytes } = limits;
  if (typeof deps.now !== "function" || typeof deps.randomBytes !== "function") throw new TypeError("handles: invalid dependencies");
  if (!isBound(ttlMs) || !isBound(maxEntries) || !isBound(maxBytes)) throw new TypeError("handles: invalid limits");

  // In issuance order, which is also expiry order: the lifetime is one constant and time does not run back.
  const entries = new Map<string, Entry>();
  // Handles that are gone while an observation still holds their snapshot. Counted against both bounds, and never
  // issued again while they are here.
  const held = new Set<string>();
  let bytes = 0;
  let latest: number | null = null;
  let closed = false;

  // The latest time read so far, or null when the clock cannot be read: then nothing is valid and nothing is issued.
  function clock(): number | null {
    let now: number;
    try { now = deps.now(); } catch { return null; }
    if (typeof now !== "number" || !Number.isFinite(now) || Math.abs(now) > Number.MAX_SAFE_INTEGER) return null;
    if (latest === null || now > latest) latest = now;
    return latest;
  }

  function detach(handle: string, e: Entry): void {
    entries.delete(handle);
    e.attached = false;
    if (e.pins > 0) held.add(handle);
    else bytes -= e.bytes;
  }

  // Removes what has expired. Expiry is final: the entry is deleted, so no later clock reading brings it back.
  function expire(now: number): void {
    for (const [handle, e] of entries) {
      if (now < e.expiresAt) break;
      detach(handle, e);
    }
  }

  function fresh(): string | null {
    for (let attempt = 0; attempt < 4; attempt++) {
      let raw: unknown;
      try { raw = deps.randomBytes(HANDLE_RANDOM_BYTES); } catch { return null; }
      if (!(raw instanceof Uint8Array) || raw.length !== HANDLE_RANDOM_BYTES) return null;
      const handle = encode(raw);
      // A source that repeats itself gets no second entry under one name, and no name that is still held.
      if (!entries.has(handle) && !held.has(handle)) return handle;
    }
    return null;
  }

  function issue(snapshot: ResolutionSnapshot): string | null {
    if (closed) return null;
    const now = clock();
    if (now === null) return null;
    expire(now);
    const handle = fresh();
    if (handle === null) return null;
    let own: ResolutionSnapshot;
    // A copy of plain values, made and frozen here: no reference to anything the caller holds is kept.
    try { own = deepFreeze(JSON.parse(JSON.stringify(snapshot)) as ResolutionSnapshot); } catch { return null; }
    const size = retainedBytes(handle, own);
    if (size > maxBytes) return null;
    // Oldest first, until the new entry fits both bounds. Evicting a snapshot that a running observation holds frees
    // nothing, so those stay. The eviction is decided in full before any of it is done: when even all of it would not
    // make room, nothing is issued and nothing is lost.
    let overEntries = entries.size + held.size + 1 - maxEntries;
    let overBytes = bytes + size - maxBytes;
    const evicted: [string, Entry][] = [];
    for (const [name, e] of entries) {
      if (overEntries <= 0 && overBytes <= 0) break;
      if (e.pins > 0) continue;
      evicted.push([name, e]);
      overEntries--;
      overBytes -= e.bytes;
    }
    if (overEntries > 0 || overBytes > 0) return null;
    for (const [name, e] of evicted) detach(name, e);
    entries.set(handle, { snapshot: own, bytes: size, expiresAt: now + ttlMs, pins: 0, attached: true });
    bytes += size;
    return handle;
  }

  function acquire(handle: string): Lease | null {
    if (closed || typeof handle !== "string") return null;
    const now = clock();
    if (now === null) return null;
    expire(now);
    const e = entries.get(handle);
    if (e === undefined) return null;
    e.pins++;
    let holding = true;
    return Object.freeze({
      snapshot: e.snapshot,
      live(): boolean {
        if (!holding || closed) return false;
        const at = clock();
        if (at === null) return false;
        expire(at);
        return e.attached;
      },
      release(): void {
        if (!holding) return;
        holding = false;
        e.pins--;
        if (!e.attached && e.pins === 0 && held.delete(handle)) bytes -= e.bytes;
      },
    });
  }

  function revoke(handle: string): void {
    const e = entries.get(handle);
    if (e !== undefined) detach(handle, e);
  }

  function close(): void {
    closed = true;
    for (const [handle, e] of [...entries]) detach(handle, e);
  }

  return Object.freeze({
    issue, acquire, revoke, close,
    stats: (): HandleStats => ({ entries: entries.size, held: held.size, bytes, closed }),
  });
}
