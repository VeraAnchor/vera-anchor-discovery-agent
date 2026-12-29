// Internal strict-reading and freezing helpers. Not exported from the package root.
import type { Network, ValidationCode, ValidationError, Validated } from "./contracts.ts";
import { NETWORKS } from "./contracts.ts";

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

export function fail<T>(code: ValidationCode, field: string | null): Validated<T> {
  const error: ValidationError = Object.freeze({ code, field });
  return Object.freeze({ ok: false as const, error });
}

export function pass<T>(value: T): Validated<T> {
  return Object.freeze({ ok: true as const, value: deepFreeze(value) });
}

export type Fields = ReadonlyMap<string, unknown>;

// Read a plain, closed data object. Never invokes getters, never reflects caller keys, never rethrows.
export function readClosed(value: unknown, allowed: readonly string[], field: string | null): Fields | ValidationError {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { code: "input_not_object", field };
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return { code: "input_not_object", field };
    const out = new Map<string, unknown>();
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || !allowed.includes(key)) return { code: "unknown_field", field };
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (d === undefined || !("value" in d) || d.enumerable !== true) return { code: "input_unreadable", field };
      out.set(key, d.value);
    }
    return out;
  } catch {
    return { code: "input_unreadable", field };
  }
}

export function isError(x: Fields | ValidationError): x is ValidationError {
  return !(x instanceof Map);
}

export function requireFields(fields: Fields, required: readonly string[]): ValidationError | null {
  for (const key of required) if (!fields.has(key)) return { code: "missing_field", field: key };
  return null;
}

export function readNetwork(fields: Fields, field = "network"): Network | ValidationError {
  if (!fields.has(field)) return { code: "network_required", field };
  const v = fields.get(field);
  if (typeof v !== "string" || !(NETWORKS as readonly string[]).includes(v)) return { code: "network_invalid", field };
  return v as Network;
}

// True when every code unit forms well-formed UTF-16 (no lone surrogates).
export function isWellFormedUtf16(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (n < 0xdc00 || n > 0xdfff) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

// C0, DEL, C1 and bidirectional formatting controls.
export function hasHostileControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return true;
    if (c === 0x061c || c === 0x200e || c === 0x200f) return true;
    if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
  }
  return false;
}

export function isPositiveSafeInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
}
