import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicationObservationSnapshot } from "../src/index.ts";
import { decimalInteger, decodeTokenJson, NumberToken, tokenInteger } from "../src/json.ts";
import { eligible, harness, page, ref, searchInput } from "./explorer-fixtures.ts";

const invalid = { kind: "source", source: "explorer", layer: "client_gate", status: "unavailable", reasonCode: "response_invalid" };

async function locator(over: Record<string, unknown>) {
  const r = await harness({ body: { ...eligible(), ...over } }).client.resolve(ref());
  return r.kind === "resolution" ? r.observation.publication : r;
}

test("message-only locator is normalized; numeric and string sequences agree", async () => {
  const p = await locator({ publication_version_topic_id: null, publication_version_sequence_number: null, publication_version_message_id: "0.0.123@7" });
  assert.deepEqual(p, { network: "testnet", entityKind: "dataset_version", entityId: ref().datasetVersionId, topicId: "0.0.123", sequenceNumber: 7, messageId: "7@0.0.123", transactionId: null });
  assert.deepEqual(await locator({ publication_version_sequence_number: 7 }), await locator({}));
  assert.deepEqual(await locator({ publication_version_message_id: null }), await locator({}));
  assert.equal((await locator({ publication_version_sequence_number: "9007199254740991", publication_version_message_id: null }) as { sequenceNumber: number }).sequenceNumber, 9007199254740991);
});

test("malformed or contradictory groups reject without downgrade, including the unused Dataset group", async () => {
  const bad: Record<string, unknown>[] = [
    { publication_version_message_id: "8@0.0.123" },
    { publication_version_sequence_number: "9007199254740992", publication_version_message_id: null },
    { publication_version_sequence_number: "07" },
    { publication_version_sequence_number: 0 },
    { publication_version_sequence_number: 7.5 },
    { publication_version_topic_id: "0.0.0123" },
    { publication_version_topic_id: "0.0.0" },
    { publication_version_topic_id: null, publication_version_message_id: null },
    { publication_version_message_id: "7@0.0.123@x" },
    { publication_version_transaction_id: "0.0.9@abc" },
    { publication_version_transaction_id: 5 },
    { publication_dataset_message_id: "garbage" },
    { publication_dataset_visibility: null },
    { publication_version_visibility: 1 },
  ];
  for (const m of bad) assert.deepEqual(await locator(m), invalid, JSON.stringify(m));
  const missingSlot = eligible();
  delete missingSlot.publication_dataset_transaction_id;
  assert.deepEqual(await harness({ body: missingSlot }).client.resolve(ref()), invalid);
});

// Replaces one member with raw JSON text: stringifying a JS number would round before the client sees it.
function rawDetail(over: Record<string, string>): string {
  let t = JSON.stringify(eligible());
  for (const [k, v] of Object.entries(over)) {
    const next = t.replace(new RegExp(`"${k}":(?:"[^"]*"|null|[0-9]+)`), `"${k}":${v}`);
    assert.notEqual(next, t, k);
    t = next;
  }
  return t;
}
const resolveRaw = (over: Record<string, string>) => harness({ body: rawDetail(over) }).client.resolve(ref());
const VSEQ = "publication_version_sequence_number", VMSG = "publication_version_message_id";
const DSEQ = "publication_dataset_sequence_number", DMSG = "publication_dataset_message_id";

test("numeric and string sequences at the safe boundary keep exact locator identity", async () => {
  for (const seq of ["1", "9007199254740990", "9007199254740991"]) {
    for (const token of [seq, `"${seq}"`]) {
      for (const msg of ["null", `"${seq}@0.0.123"`, `"0.0.123@${seq}"`]) {
        const r = await resolveRaw({ [VSEQ]: token, [VMSG]: msg });
        if (r.kind !== "resolution") return assert.fail(`${token} ${msg}`);
        assert.equal(String(r.observation.publication?.sequenceNumber), seq);
        assert.equal(r.observation.publication?.messageId, `${seq}@0.0.123`);
        assert.equal(r.mirrorEligible, true);
      }
    }
  }
});

test("rounded, fractional, exponent, padded and unsafe sequences reject in both groups with no facts", async () => {
  const numbers = [
    "9007199254740990.9", "9007199254740991.1", "9007199254740991.0", "9007199254740992", "9007199254740993",
    "7.0000000000000001", "7.0", "7e0", "70E-1", "0", "-0", "-7", "1e400", "1e-9999",
  ];
  const texts = [...numbers, "07", " 7", "+7", "", "99999999999999999", "0x7"].map((s) => JSON.stringify(s));
  for (const token of [...numbers, ...texts]) {
    assert.deepEqual(await resolveRaw({ [VSEQ]: token, [VMSG]: "null" }), invalid, `version ${token}`);
    assert.deepEqual(await resolveRaw({ [DSEQ]: token, [DMSG]: "null" }), invalid, `unused dataset ${token}`);
  }
  // A message matching the rounded value does not rescue the token.
  assert.deepEqual(await resolveRaw({ [VSEQ]: "9007199254740990.9", [VMSG]: "\"9007199254740991@0.0.123\"" }), invalid);
  assert.deepEqual(await resolveRaw({ [VSEQ]: "7.0000000000000001" }), invalid);
  for (const seq of ["9007199254740992", "9007199254740993", "07", "7.0", "7e0"]) {
    for (const msg of [`"${seq}@0.0.123"`, `"0.0.123@${seq}"`]) {
      assert.deepEqual(await resolveRaw({ publication_version_topic_id: "null", [VSEQ]: "null", [VMSG]: msg }), invalid, msg);
    }
  }
});

test("detail version is judged on its source text; unconsumed numbers are ignored", async () => {
  const unavailable = { ...invalid, reasonCode: "identity_unavailable" };
  for (const v of ["1.00000000000000001", "1.0", "1e0", "2147483648", "2147483646.9999999999"]) {
    assert.deepEqual(await resolveRaw({ version: v }), unavailable, v);
  }
  const max = await resolveRaw({ version: "2147483647" });
  assert.equal(max.kind === "resolution" && max.observation.version, 2147483647);
  const extra = rawDetail({}).replace("{", "{\"unused\":[1.5,1e400],");
  assert.equal((await harness({ body: extra }).client.resolve(ref())).kind, "resolution");
  // An inexact number in an optional field is present and malformed, never absent.
  const deleted = rawDetail({}).replace("{", "{\"deleted_at\":1.5,");
  assert.deepEqual(await harness({ body: deleted }).client.resolve(ref()), invalid);
});

const decodeText = (text: string) => decodeTokenJson(new TextEncoder().encode(text));

test("number tokens keep their source text; conversion requires exact canonical in-range digits", () => {
  const forms = ["9007199254740990.9", "9007199254740991.1", "9007199254740992", "9007199254740991e0", "7e0", "7E+0", "70e-1", "-7", "-0", "7.0", "1e400"];
  for (const source of forms) {
    const r = decodeText(`{"a":[{"n":${source}}]}`);
    if (!r.ok) return assert.fail(source);
    const n = (r.value as { a: { n: unknown }[] }).a[0]?.n;
    assert.ok(n instanceof NumberToken);
    assert.equal(n.source, source);
    assert.equal(tokenInteger(n, Number.MAX_SAFE_INTEGER), null, source);
  }
  for (const [text, max, want] of [
    ["0", 5, 0], ["5", 5, 5], ["6", 5, null], ["10", 5, null], ["2147483647", 2147483647, 2147483647], ["2147483648", 2147483647, null],
    ["9007199254740990", Number.MAX_SAFE_INTEGER, 9007199254740990], ["9007199254740991", Number.MAX_SAFE_INTEGER, 9007199254740991],
    ["+7", 9, null], ["07", 99, null], ["", 9, null], [" 7", 9, null], ["7\n", 9, null],
  ] as const) assert.equal(decimalInteger(text, max), want, JSON.stringify(text));
  // Only tokens count as JSON numbers: no string, number or lookalike object.
  for (const v of ["7", 7, { source: "7" }, null, undefined]) assert.equal(tokenInteger(v, 9), null);
});

test("no rejected number token reaches Number() or JSON.parse in either operation", async () => {
  const converted: string[] = [], parsed: string[] = [];
  const savedNumber = globalThis.Number, savedParse = JSON.parse;
  const run = async (op: "search" | "resolve", body: string) => {
    const h = harness({ body });
    converted.length = parsed.length = 0;
    globalThis.Number = new Proxy(savedNumber, { apply: (t, self, args) => { converted.push(String(args[0])); return Reflect.apply(t, self, args); } });
    JSON.parse = (text: string) => { parsed.push(text); return savedParse(text); };
    try {
      return (await (op === "search" ? h.client.search(searchInput()) : h.client.resolve(ref()))).kind;
    } finally {
      globalThis.Number = savedNumber;
      JSON.parse = savedParse;
    }
  };
  const pageText = JSON.stringify(page());
  for (const bad of ["9007199254740990.9", "9007199254740991.1", "9007199254740992", "1e0", "-1", "1.0"]) {
    for (const [op, body] of [
      ["resolve", rawDetail({ [VSEQ]: bad, [VMSG]: "null" })], ["resolve", rawDetail({ [DSEQ]: bad, [DMSG]: "null" })],
      ["resolve", rawDetail({ version: bad })],
      ["search", pageText.replace('"count":1', `"count":${bad}`)], ["search", pageText.replace('"active_version":1', `"active_version":${bad}`)],
    ] as const) {
      assert.ok(body.includes(`:${bad}`));
      assert.equal(await run(op, body), "source", `${op} ${bad}`);
      assert.equal(converted.includes(bad), false, `converted ${bad}`);
      assert.ok(parsed.length > 0 && parsed.every((t) => t.startsWith("\"")), "only string tokens are parsed");
    }
  }
  // Control: the spies see an accepted token converted.
  assert.equal(await run("resolve", rawDetail({ [VSEQ]: "9007199254740991", [VMSG]: "null" })), "resolution");
  assert.ok(converted.includes("9007199254740991"));
});

test("token decoding matches JSON.parse on everything but numbers and keeps every strictness gate", () => {
  for (const text of [
    "{}", "[]", "null", "true", "\"\"", "[[],{},[null,false]]", "{\"\":{\"a\":\"\\u00e9\\n\\\"\\/\\ud83d\\ude00\\ud800\"}}",
    "{\"__proto__\":{\"x\":true},\"constructor\":null,\"toString\":\"s\"}", " { \"b\" : [ \"1e0\" ] , \"a\" : \"NumberToken\" } ",
  ]) {
    const r = decodeText(text);
    assert.deepEqual(r, { ok: true, value: JSON.parse(text) }, text);
    assert.equal(r.ok && JSON.stringify(r.value), JSON.stringify(JSON.parse(text)));
  }
  const proto = decodeText("{\"__proto__\":{\"polluted\":true}}");
  assert.equal(proto.ok && Object.getPrototypeOf(proto.value), Object.prototype);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  for (const bad of ["{\"a\":1,\"\\u0061\":1}", "[01]", "[+1]", "[1.]", "[.5]", "[--1]", "[1,]", "1 2", "[".repeat(65) + "]".repeat(65)]) {
    assert.deepEqual(decodeText(bad), { ok: false, failure: "json_invalid" }, bad);
  }
  assert.deepEqual(decodeTokenJson(new Uint8Array([0x22, 0xff, 0x22])), { ok: false, failure: "encoding_invalid" });
});

test("version publication preferred; never mixes columns; transaction spelling kept", async () => {
  const p = await locator({ publication_version_transaction_id: "0.0.9-1700000000-1" });
  assert.equal((p as { entityKind: string }).entityKind, "dataset_version");
  assert.equal((p as { topicId: string }).topicId, "0.0.123");
  assert.equal((p as { transactionId: string }).transactionId, "0.0.9-1700000000-1");
});

test("projected observation is coherent with the Phase 1A snapshot contract", async () => {
  const r = await harness({ body: eligible() }).client.resolve(ref());
  if (r.kind !== "resolution") return assert.fail(r.kind);
  const explorer = { source: "explorer", status: "resolved", reasonCode: null, observation: r.observation };
  const mirror = { source: "mirror", status: "unavailable", reasonCode: "MIRROR_TRANSPORT_UNAVAILABLE", observation: null };
  assert.equal(createPublicationObservationSnapshot({ ref: ref(), explorer, mirror }).ok, true);
  for (const body of [{ ...eligible(), publication_version_topic_id: null, publication_version_sequence_number: null, publication_version_message_id: null, publication_version_transaction_id: null }]) {
    const d = await harness({ body }).client.resolve(ref());
    if (d.kind !== "resolution") return assert.fail(d.kind);
    const skip = { source: "mirror", status: "not_attempted", reasonCode: "DATASET_ONLY_PUBLICATION", observation: null };
    assert.equal(createPublicationObservationSnapshot({ ref: ref(), explorer: { ...explorer, observation: d.observation }, mirror: skip }).ok, true);
  }
});
