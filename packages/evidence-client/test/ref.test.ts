import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDatasetRef, sameDatasetRef } from "../src/index.ts";
import { isDeepFrozen, ref, V } from "./fixtures.ts";

const err = (input: unknown) => {
  const r = parseDatasetRef(input);
  assert.equal(r.ok, false);
  return r.ok ? null : r.error;
};

test("valid ref is accepted, copied and deeply frozen", () => {
  const input = ref();
  const r = parseDatasetRef(input);
  assert.ok(r.ok);
  assert.deepEqual(r.value, input);
  assert.notEqual(r.value, input);
  assert.ok(isDeepFrozen(r));
  input.datasetKey = "changed";
  assert.equal(r.value.datasetKey, "demo");
  assert.throws(() => { (r.value as { datasetKey: string }).datasetKey = "x"; }, TypeError);
});

test("both networks accepted; same key on each network stays distinct", () => {
  const t = parseDatasetRef(ref());
  const m = parseDatasetRef({ ...ref(), network: "mainnet" });
  assert.ok(t.ok && m.ok);
  assert.equal(sameDatasetRef(t.value, m.value), false);
});

test("missing network is network_required, never defaulted", () => {
  const { network: _n, ...rest } = ref();
  assert.deepEqual(err(rest), { code: "network_required", field: "network" });
  assert.deepEqual(err({ ...ref(), network: undefined }), { code: "network_invalid", field: "network" });
});

test("wrong or coerced network is rejected", () => {
  for (const network of ["TESTNET", "Testnet", " testnet", "previewnet", "", null, 0, true, ["testnet"], new String("testnet")]) {
    assert.deepEqual(err({ ...ref(), network }), { code: "network_invalid", field: "network" });
  }
});

test("unknown, symbol and accessor fields are rejected without reflecting the key", () => {
  const e = err({ ...ref(), extra: 1 });
  assert.deepEqual(e, { code: "unknown_field", field: null });
  assert.equal(JSON.stringify(e).includes("extra"), false);
  assert.deepEqual(err({ ...ref(), [Symbol("s")]: 1 }), { code: "unknown_field", field: null });
  const withGetter = ref() as Record<string, unknown>;
  let invoked = false;
  Object.defineProperty(withGetter, "datasetKey", { enumerable: true, get() { invoked = true; return "demo"; } });
  assert.deepEqual(err(withGetter), { code: "input_unreadable", field: null });
  assert.equal(invoked, false);
  const hidden = ref() as Record<string, unknown>;
  Object.defineProperty(hidden, "datasetKey", { enumerable: false, value: "demo" });
  assert.deepEqual(err(hidden), { code: "input_unreadable", field: null });
});

test("non-plain inputs are rejected", () => {
  for (const input of [null, undefined, "demo", 1, [], new Map(), new (class X {})(), Object.create({ type: "dataset" })]) {
    assert.equal(err(input)?.code, "input_not_object");
  }
  const nullProto = Object.assign(Object.create(null), ref());
  assert.ok(parseDatasetRef(nullProto).ok);
});

test("missing fields and wrong type", () => {
  const { datasetVersionId: _v, ...noVersion } = ref();
  assert.deepEqual(err(noVersion), { code: "missing_field", field: "datasetVersionId" });
  assert.deepEqual(err({ ...ref(), type: "Dataset" }), { code: "type_invalid", field: "type" });
  assert.deepEqual(err({ ...ref(), type: "sage" }), { code: "type_invalid", field: "type" });
});

test("key case is preserved and significant", () => {
  const a = parseDatasetRef({ ...ref(), datasetKey: "Demo" });
  const b = parseDatasetRef(ref());
  assert.ok(a.ok && b.ok);
  assert.equal(a.value.datasetKey, "Demo");
  assert.equal(sameDatasetRef(a.value, b.value), false);
  const c = parseDatasetRef({ ...ref(), datasetKey: "A:b" });
  assert.ok(c.ok);
});

test("reserved, prototype, path-like and malformed keys are rejected", () => {
  for (const k of ["metrics", "__proto__", "constructor", "prototype"]) {
    assert.deepEqual(err({ ...ref(), datasetKey: k }), { code: "key_reserved", field: "datasetKey" });
  }
  for (const k of ["../x", "a..b", "..", "a/b", "a\\b", "%2F", "a%2Fb", "", " demo", "demo ", "-demo", ".demo", "_demo",
    "a?b", "a#b", "a b", "d\u00e9mo", "x".repeat(257), "demo\n", "demo\u0000"]) {
    assert.deepEqual(err({ ...ref(), datasetKey: k }), { code: "key_invalid", field: "datasetKey" }, JSON.stringify(k));
  }
  assert.ok(parseDatasetRef({ ...ref(), datasetKey: "x".repeat(256) }).ok);
  assert.ok(parseDatasetRef({ ...ref(), datasetKey: "Metrics" }).ok);
  assert.deepEqual(err({ ...ref(), datasetKey: 7 }), { code: "wrong_type", field: "datasetKey" });
});

test("version id must be an exact lowercase UUID", () => {
  const lettered = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  assert.ok(parseDatasetRef({ ...ref(), datasetVersionId: lettered }).ok);
  for (const v of ["v1", lettered.toUpperCase(), "Aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",` ${V}`, `${V} `, V.replace(/-/g, ""), `{${V}}`, ""]) {
    assert.deepEqual(err({ ...ref(), datasetVersionId: v }), { code: "version_id_invalid", field: "datasetVersionId" });
  }
  assert.deepEqual(err({ ...ref(), datasetVersionId: 1 }), { code: "wrong_type", field: "datasetVersionId" });
});

test("JSON-parsed own __proto__ key is an unknown field and pollutes nothing", () => {
  const input = JSON.parse('{"type":"dataset","network":"testnet","datasetKey":"demo","datasetVersionId":"' + V + '","__proto__":{"polluted":true}}');
  assert.deepEqual(err(input), { code: "unknown_field", field: null });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("throwing proxies yield a stable sanitized error", () => {
  const marker = "LEAK_MARKER_SECRET";
  const hostile = new Proxy({}, { ownKeys() { throw new Error(marker); } });
  const e = err(hostile);
  assert.deepEqual(e, { code: "input_unreadable", field: null });
  assert.equal(JSON.stringify(e).includes(marker), false);
  const revocable = Proxy.revocable({}, {});
  revocable.revoke();
  assert.deepEqual(err(revocable.proxy), { code: "input_unreadable", field: null });
});

test("errors are stable across repeated calls and frozen", () => {
  const a = parseDatasetRef({ ...ref(), datasetKey: "metrics" });
  const b = parseDatasetRef({ ...ref(), datasetKey: "metrics" });
  assert.deepEqual(a, b);
  assert.ok(isDeepFrozen(a));
});
