import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSearchInput } from "../src/index.ts";
import { isDeepFrozen } from "./fixtures.ts";

const base = () => ({ type: "dataset", network: "testnet", q: "demo" } as Record<string, unknown>);
const err = (input: unknown) => {
  const r = parseSearchInput(input);
  assert.equal(r.ok, false);
  return r.ok ? null : r.error;
};

test("valid search trims q and defaults limit to 10", () => {
  const r = parseSearchInput({ ...base(), q: " demo " });
  assert.ok(r.ok);
  assert.deepEqual(r.value, { type: "dataset", network: "testnet", q: "demo", limit: 10 });
  assert.ok(isDeepFrozen(r));
});

test("query delimiters stay data", () => {
  const r = parseSearchInput({ ...base(), q: "a !%_&+", limit: 1 });
  assert.ok(r.ok);
  assert.equal(r.value.q, "a !%_&+");
});

test("limit bounds and no coercion", () => {
  for (const limit of [1, 20]) assert.ok(parseSearchInput({ ...base(), limit }).ok);
  for (const limit of [0, 21, -1, -0, 1.5, Number.NaN, Infinity]) {
    assert.deepEqual(err({ ...base(), limit }), { code: "limit_invalid", field: "limit" });
  }
  for (const limit of ["5", null, true, [5], new Number(5), 5n]) {
    assert.deepEqual(err({ ...base(), limit }), { code: "wrong_type", field: "limit" });
  }
  assert.deepEqual(err({ ...base(), limit: undefined }), { code: "wrong_type", field: "limit" });
});

test("network is explicit", () => {
  const { network: _n, ...rest } = base();
  assert.deepEqual(err(rest), { code: "network_required", field: "network" });
  assert.deepEqual(err({ ...base(), network: "MAINNET" }), { code: "network_invalid", field: "network" });
});

test("q length bounds after trim", () => {
  assert.ok(parseSearchInput({ ...base(), q: "x".repeat(128) }).ok);
  assert.ok(parseSearchInput({ ...base(), q: `  ${"x".repeat(128)}  ` }).ok);
  for (const q of ["", "   ", "x".repeat(129)]) assert.deepEqual(err({ ...base(), q }), { code: "query_length", field: "q" });
  assert.deepEqual(err({ ...base(), q: 1 }), { code: "wrong_type", field: "q" });
  const { q: _q, ...noQ } = base();
  assert.deepEqual(err(noQ), { code: "missing_field", field: "q" });
});

test("hostile Unicode is rejected before trimming", () => {
  const hostile = [
    "demo\u0000", "\tdemo", "demo\n", "de\u007fmo", "de\u0085mo", "de\u009fmo",
    "de\u202emo", "de\u2066mo", "de\u2069mo", "de\u200fmo", "de\u061cmo",
    "de\ud800mo", "de\udc00mo", "demo\ud83d",
  ];
  for (const q of hostile) assert.deepEqual(err({ ...base(), q }), { code: "query_invalid", field: "q" }, JSON.stringify(q));
  assert.ok(parseSearchInput({ ...base(), q: "d\u00e9mo \ud83d\ude00" }).ok);
});

test("unknown search fields such as cursor or url are rejected", () => {
  for (const extra of ["cursor", "url", "headers", "program", "visibility"]) {
    assert.deepEqual(err({ ...base(), [extra]: "x" }), { code: "unknown_field", field: null });
  }
});
