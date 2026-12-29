// Strict JSON intake for untrusted response bytes (02:112, 03:52).
// JSON.parse silently keeps the last duplicate member, so a grammar scan runs first: RFC 8259 syntax only,
// bounded nesting, and no two members of one object with equal names after escape decoding. The scan also builds
// the value with each number left as its source token, because JSON.parse rounds a number before anyone can
// inspect it. No failure result reflects input text.

export const JSON_MAX_DEPTH = 64;

export type JsonFailure = "encoding_invalid" | "json_invalid";

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const HEX4 = /^[0-9a-fA-F]{4}$/;

// One JSON number exactly as written, not converted. Parsed JSON cannot otherwise yield an instance, so an
// unconsumed or misplaced number fails every string, boolean, null and array check by type.
export class NumberToken {
  readonly source: string;
  constructor(source: string) { this.source = source; }
}

// Returned by the scan on a grammar error; distinct from every JSON value.
const BAD = Symbol("bad");

class Scan {
  readonly t: string;
  i = 0;
  constructor(t: string) { this.t = t; }

  ws(): void {
    const t = this.t;
    while (this.i < t.length) {
      const c = t.charCodeAt(this.i);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return;
      this.i++;
    }
  }

  // Returns the raw string token including quotes, or null on a grammar error.
  str(): string | null {
    const t = this.t;
    const start = this.i;
    if (t.charCodeAt(this.i) !== 0x22) return null;
    this.i++;
    while (this.i < t.length) {
      const c = t.charCodeAt(this.i);
      if (c === 0x22) { this.i++; return t.slice(start, this.i); }
      if (c < 0x20) return null;
      if (c === 0x5c) {
        const e = t[this.i + 1];
        if (e === "u") {
          if (!HEX4.test(t.slice(this.i + 2, this.i + 6))) return null;
          this.i += 6;
          continue;
        }
        if (e === undefined || !"\"\\/bfnrt".includes(e)) return null;
        this.i += 2;
        continue;
      }
      this.i++;
    }
    return null;
  }

  // Decodes the escapes of one string token. Only string tokens ever reach this parse.
  text(): unknown {
    const raw = this.str();
    return raw === null ? BAD : JSON.parse(raw);
  }

  lit(word: string, value: unknown): unknown {
    if (this.t.startsWith(word, this.i)) { this.i += word.length; return value; }
    return BAD;
  }

  num(): unknown {
    NUMBER.lastIndex = this.i;
    const m = NUMBER.exec(this.t);
    if (m === null || m[0].length === 0) return BAD;
    this.i += m[0].length;
    return new NumberToken(m[0]);
  }

  value(depth: number): unknown {
    if (depth > JSON_MAX_DEPTH) return BAD;
    this.ws();
    const c = this.t[this.i];
    if (c === "{") return this.object(depth + 1);
    if (c === "[") return this.array(depth + 1);
    if (c === "\"") return this.text();
    if (c === "t") return this.lit("true", true);
    if (c === "f") return this.lit("false", false);
    if (c === "n") return this.lit("null", null);
    if (c === "-" || (c !== undefined && c >= "0" && c <= "9")) return this.num();
    return BAD;
  }

  object(depth: number): unknown {
    if (depth > JSON_MAX_DEPTH) return BAD;
    this.i++;
    const out = {};
    const names = new Set<string>();
    this.ws();
    if (this.t[this.i] === "}") { this.i++; return out; }
    for (;;) {
      this.ws();
      const name = this.text();
      if (typeof name !== "string" || names.has(name)) return BAD;
      names.add(name);
      this.ws();
      if (this.t[this.i] !== ":") return BAD;
      this.i++;
      const value = this.value(depth);
      if (value === BAD) return BAD;
      // Defined, not assigned: "__proto__" stays an inert own member, as in JSON.parse.
      Object.defineProperty(out, name, { value, writable: true, enumerable: true, configurable: true });
      this.ws();
      const n = this.t[this.i];
      this.i++;
      if (n === "}") return out;
      if (n !== ",") return BAD;
    }
  }

  array(depth: number): unknown {
    if (depth > JSON_MAX_DEPTH) return BAD;
    this.i++;
    const out: unknown[] = [];
    this.ws();
    if (this.t[this.i] === "]") { this.i++; return out; }
    for (;;) {
      const value = this.value(depth);
      if (value === BAD) return BAD;
      out.push(value);
      this.ws();
      const n = this.t[this.i];
      this.i++;
      if (n === "]") return out;
      if (n !== ",") return BAD;
    }
  }
}

function scan(text: string): unknown {
  const s = new Scan(text);
  try {
    const value = s.value(0);
    s.ws();
    return s.i === text.length ? value : BAD;
  } catch {
    return BAD;
  }
}

// True when text is one strict JSON value with no duplicate member names at any depth.
export function isStrictJsonText(text: string): boolean {
  return scan(text) !== BAD;
}

const DECIMAL_TEXT = /^(?:0|[1-9][0-9]*)$/;

// Exact nonnegative integer from its decimal text, or null. The digits are compared with max (a safe integer)
// first and Number() runs only on text already proven exact and in range. Signs, fractions, exponents and padding
// are never converted.
export function decimalInteger(text: string, max: number): number | null {
  if (!DECIMAL_TEXT.test(text)) return null;
  const limit = String(max);
  if (text.length > limit.length || (text.length === limit.length && text > limit)) return null;
  return Number(text);
}

// As decimalInteger, for a consumed JSON number field. Anything but a number token is null.
export function tokenInteger(value: unknown, max: number): number | null {
  return value instanceof NumberToken ? decimalInteger(value.source, max) : null;
}

type Decoded = { ok: true; value: unknown } | { ok: false; failure: JsonFailure };

// Strict UTF-8 (fatal, no BOM) then strict JSON. Returns the parsed value or a failure class.
export function decodeStrictJson(bytes: Uint8Array): Decoded {
  const text = decodeUtf8(bytes);
  if (text === null) return { ok: false, failure: "encoding_invalid" };
  if (!isStrictJsonText(text)) return { ok: false, failure: "json_invalid" };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, failure: "json_invalid" };
  }
}

// As decodeStrictJson, but every number stays a NumberToken for its consumer to convert with tokenInteger.
export function decodeTokenJson(bytes: Uint8Array): Decoded {
  const text = decodeUtf8(bytes);
  if (text === null) return { ok: false, failure: "encoding_invalid" };
  const value = scan(text);
  return value === BAD ? { ok: false, failure: "json_invalid" } : { ok: true, value };
}

function decodeUtf8(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
