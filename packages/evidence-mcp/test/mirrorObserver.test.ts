// The observation adapter over the published verifier, the Mirror transport and the client's snapshot (05 rows 12, 14, 16, 30-41,
// 53, 54, 58, 59, 65). Offline: every reply is synthetic, and the verifier is the real one.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { after, test } from "node:test";
import { resolveHederaPublicationV1 } from "@veraanchor/verifier/dataset";
import "./fixtures/source-client.ts";
import * as C from "../../evidence-client/src/index.ts";
import { tick } from "./fixtures/fakeNet.ts";
import type { Answers } from "./fixtures/fakeNet.ts";
import {
  b64, CASES, chunk, drive, isIdle, JSON_TYPE, locatorOf, messagePath, mirrorRig, NETWORKS, refOf, reply, requestOf, row, sha3, snapshotOf, T, table, txPath, txRow, V, windowPath,
} from "./fixtures/mirror.ts";
import type { Call } from "./fixtures/mirror.ts";

const { createMirrorObserver, MirrorObservationError, toOutcome } = await import("../src/mirrorObserver.ts");
const { MIRROR_LIMITS } = await import("../src/mirrorTransport.ts");
const { createExplorerHttpTransport } = await import("../src/transportNode.ts");

let ambient = 0;
globalThis.fetch = () => { ambient++; throw new Error("ambient fetch"); };
after(() => { assert.equal(ambient, 0, "the global fetch was used"); });

function rig(answers?: Answers) {
  const r = mirrorRig(answers);
  const observer = createMirrorObserver(r.deps);
  return {
    ...r, observer,
    observe: (request: unknown, answer: (path: string, x: Call) => void, signal = new AbortController().signal) => drive(r, observer.observe(request as C.PublicationObservationRequest, signal), answer),
  };
}
const stopsAs = (p: Promise<unknown>, code: string, label = ""): Promise<void> => assert.rejects(p, (e: unknown) => {
  assert.ok(e instanceof MirrorObservationError, label);
  assert.deepEqual([e.code, e.message, e.cause, Object.keys(e).sort()], [code, code, undefined, ["code", "name"]], label);
  return true;
});
// Starts an observation and answers its message, so that whatever follows is being read.
async function begun(signal: AbortSignal, first: unknown, over: object = {}) {
  const r = rig();
  const result = r.observer.observe(requestOf("testnet", over), signal);
  result.catch(() => {});
  await tick();
  reply(r.calls[0] as Call, first);
  await tick();
  return { r, result };
}

// ---- What is observed ----

test("a message on either network: its own URL, and exactly the verifier's facts in a snapshot the client accepts", async () => {
  for (const n of NETWORKS) {
    const r = rig();
    const o = await r.observe(requestOf(n), table({ [messagePath(n)]: row(n) }));
    const facts = { network: n, topicId: CASES[n].topic, sequenceNumber: CASES[n].seq, consensusTimestamp: T, messageSha3_512: sha3("abc"), messageBytes: 3, transaction: null };
    assert.deepEqual(o, { source: "mirror", status: "resolved", reasonCode: null, observation: facts });
    assert.deepEqual([r.paths(), r.calls[0]?.options.host], [[messagePath(n)], CASES[n].host]);
    isIdle(r);
    const s = snapshotOf(n, locatorOf(n), o);
    assert.ok(s.ok);
    assert.deepEqual(s.value.checkedClaims, ["explorer_key_network", "explorer_active_version", "explorer_publication_reference", "mirror_message_locator", "mirror_message_digest_length_timestamp"]);
    assert.deepEqual([s.value.uncheckedClaims, s.value.limitations], [[...C.UNCHECKED_CLAIMS], [...C.LIMITATIONS]]);
    // Explorer's facts stay in their own block, and the message's digest stands for no other hash.
    assert.ok(s.value.explorer.status === "resolved" && s.value.explorer.observation.datasetFingerprint !== facts.messageSha3_512);
    assert.equal(JSON.stringify([o, s]).includes("LEAK") || JSON.stringify([o, s]).includes(b64("abc")), false);
  }
});

test("rows 38, 40: a successful transaction is a separate fact and binds nothing to the message", async () => {
  for (const n of NETWORKS) {
    const over = { transactionId: CASES[n].tx };
    const r = rig();
    const o = await r.observe(requestOf(n, over), table({ [messagePath(n)]: row(n), [txPath(n)]: { transactions: [txRow(n), txRow(n, { transaction_id: "0.0.1-1-1" })], verified: true } }));
    assert.ok(o.status === "resolved");
    assert.deepEqual(o.observation.transaction, { transactionId: CASES[n].tx, consensusTimestamp: "1700000009.000000001" });
    assert.notEqual(o.observation.transaction?.consensusTimestamp, o.observation.consensusTimestamp);
    assert.deepEqual(r.paths(), [messagePath(n), txPath(n)]);
    const s = snapshotOf(n, locatorOf(n, over), o);
    assert.ok(s.ok);
    assert.equal(s.value.checkedClaims.at(-1), "mirror_transaction_success");
    for (const claim of ["transaction_message_binding", "message_dataset_binding", "consensus_authenticity", "dataset_verification"] as const) assert.ok(s.value.uncheckedClaims.includes(claim));
  }
  const r = rig();
  const o = await r.observe(requestOf("testnet", { transactionId: CASES.testnet.tx }), table({ [messagePath("testnet")]: row("testnet"), [txPath("testnet")]: { transactions: [txRow("testnet", { consensus_timestamp: null })] } }));
  assert.ok(o.status === "resolved" && o.observation.transaction?.consensusTimestamp === null);
});

// ---- Chunks ----

const AT = "1700000002.000000000";
const [BEFORE, AFTER] = [windowPath("testnet", "before", AT), windowPath("testnet", "after", AT)];
const PARTS = [chunk(1, 3, "one-"), chunk(2, 3, "two-"), chunk(3, 3, "three")] as const;

test("a chunked message: at most four GETs, two at once, and the digest of the whole message at the named part's own time", async () => {
  const r = rig();
  let most = 0;
  const replies = { [messagePath("testnet")]: PARTS[1], [BEFORE]: { messages: [PARTS[1], PARTS[0]] }, [AFTER]: { messages: [PARTS[1], PARTS[2], row("testnet", { sequence_number: 50000 })] }, [txPath("testnet")]: { transactions: [txRow("testnet")] } };
  const o = await r.observe(requestOf("testnet", { transactionId: CASES.testnet.tx }), (path, x) => { most = Math.max(most, r.live.requests); table(replies)(path, x); });
  assert.ok(o.status === "resolved");
  assert.deepEqual([o.observation.messageSha3_512, o.observation.messageBytes, o.observation.consensusTimestamp], [sha3("one-two-three"), 13, AT]);
  assert.deepEqual([r.paths(), most], [[messagePath("testnet"), BEFORE, AFTER, txPath("testnet")], 2]);
  isIdle(r);
  // Rows in another order give the same message, and an outer part needs one window only.
  const again = await rig().observe(requestOf("testnet"), table({ ...replies, [BEFORE]: { messages: [PARTS[0], PARTS[1]] }, [AFTER]: { messages: [PARTS[2], PARTS[1]] } }));
  assert.ok(again.status === "resolved" && again.observation.messageSha3_512 === sha3("one-two-three"));
  const first = { ...PARTS[1], chunk_info: { ...(PARTS[1].chunk_info as object), number: 1, total: 2 } };
  const second = { ...PARTS[2], chunk_info: { ...(PARTS[2].chunk_info as object), number: 2, total: 2 } };
  const outer = rig();
  assert.equal((await outer.observe(requestOf("testnet"), table({ [messagePath("testnet")]: first, [AFTER]: { messages: [first, second] } }))).status, "resolved");
  assert.equal(outer.calls.length, 2);
});

test("rows 35-36: a gap, a conflicting duplicate, another total or a malformed row gives no digest, and nothing more is read", async () => {
  const good = { [BEFORE]: { messages: [PARTS[0]] }, [AFTER]: { messages: [PARTS[2]] } };
  const cases: [string, object, string, string][] = [
    ["gap", { [BEFORE]: { messages: [] } }, "unavailable", "MIRROR_MESSAGE_REASSEMBLY_UNAVAILABLE"],
    ["unrelated rows only", { [AFTER]: { messages: [row("testnet", { sequence_number: 50000 })] } }, "unavailable", "MIRROR_MESSAGE_REASSEMBLY_UNAVAILABLE"],
    ["no window", { [AFTER]: { nothing: 1 } }, "unavailable", "MIRROR_MESSAGE_REASSEMBLY_UNAVAILABLE"],
    ["window not found", { [AFTER]: (x: Call) => { reply(x, null, 404); } }, "unavailable", "MIRROR_MESSAGE_REASSEMBLY_UNAVAILABLE"],
    ["same number twice", { [AFTER]: { messages: [PARTS[2], { ...PARTS[2], sequence_number: 50000 }] } }, "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["same row, other bytes", { [AFTER]: { messages: [PARTS[2], { ...PARTS[2], message: b64("other") }] } }, "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["another total", { [AFTER]: { messages: [chunk(3, 4, "three")] } }, "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["malformed row", { [AFTER]: { messages: [PARTS[2], row("testnet", { message: "!" })] } }, "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["101 rows", { [AFTER]: { messages: Array.from({ length: 101 }, (_, i) => row("testnet", { sequence_number: 50000 + i })) } }, "unavailable", "MIRROR_MESSAGE_REASSEMBLY_UNAVAILABLE"],
    ["another topic", { [AFTER]: { messages: [PARTS[2], row("testnet", { topic_id: "0.0.1" })] } }, "conflict", "MIRROR_MESSAGE_SCOPE_MISMATCH"],
  ];
  for (const [name, over, status, reasonCode] of cases) {
    const r = rig();
    const over_ = { transactionId: CASES.testnet.tx };
    const o = await r.observe(requestOf("testnet", over_), table({ [messagePath("testnet")]: PARTS[1], ...good, ...over }));
    assert.deepEqual(o, { source: "mirror", status, reasonCode, observation: null }, name);
    assert.equal(r.calls.length, 3, name);
    isIdle(r);
    assert.ok(snapshotOf("testnet", locatorOf("testnet", over_), o).ok, name);
  }
});

const copy = (part: Record<string, unknown>, info: object): Record<string, unknown> => ({ ...part, chunk_info: { ...(part.chunk_info as object), ...info } });
const permutations = <A>(items: readonly A[]): A[][] => (items.length < 2 ? [[...items]] : items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest])));
const INVALID = { source: "mirror", status: "unavailable", reasonCode: "MIRROR_RESPONSE_INVALID", observation: null };

test("row 36: copies of a chunk that disagree on the total or the group give no digest, in any order and in either window", async () => {
  const [one, two, three] = PARTS;
  const other = { account_id: "0.0.10", nonce: 0, scheduled: false, transaction_valid_start: "1700000000.000000001" };
  // The rows of each window, and the same rows in every order.
  const cases: [string, Record<string, unknown>[], Record<string, unknown>[]][] = [
    ["another total", [one], [copy(three, { total: 4 }), three]],
    ["another total, with the addressed part", [one, two], [two, three, copy(three, { total: 4 })]],
    ["the addressed part itself", [one], [copy(two, { total: 4 }), three]],
    ["the addressed part itself, twice", [one], [copy(two, { total: 4 }), two, three]],
    ["the addressed part in another group, and one in its place", [one], [copy(two, { initial_transaction_id: other }), { ...two, sequence_number: 50000 }, three]],
    ["across the windows", [one], [copy(one, { total: 4 }), three]],
    ["across the windows, the other way", [copy(three, { total: 4 }), one], [three]],
    ["another total, with the numbers as text", [one], [copy({ ...three, sequence_number: String(three.sequence_number) }, { total: "4" }), three]],
    ["another group", [one], [copy(three, { initial_transaction_id: other }), three]],
    ["another group and total", [one], [copy(three, { initial_transaction_id: other, total: 4 }), three]],
    ["a foreign message, named twice", [one], [three, copy({ ...three, sequence_number: 50000 }, { initial_transaction_id: other }), copy({ ...three, sequence_number: 50000 }, { initial_transaction_id: other, total: 4 })]],
  ];
  for (const [name, before, after_] of cases) {
    for (const b of permutations(before)) {
      for (const a of permutations(after_)) {
        for (const late of [1, 2]) {
          const { r, result } = await begun(new AbortController().signal, two);
          const windows = [[r.calls[1], b], [r.calls[2], a]] as [Call, unknown[]][];
          for (const [x, messages] of late === 1 ? windows.reverse() : windows) { reply(x, { messages }); await tick(); }
          assert.deepEqual(await result, INVALID, name);
          assert.equal(r.calls.length, 3, name);
          isIdle(r);
        }
      }
    }
  }
});

test("row 35: copies that agree, in any order, still give the digest of the whole message", async () => {
  const [one, two, three] = PARTS;
  const group = (three.chunk_info as { initial_transaction_id: object }).initial_transaction_id;
  const alone = copy({ ...three, sequence_number: 50000 }, { initial_transaction_id: { ...group, account_id: "0.0.10" }, total: 5 });
  const cases: [Record<string, unknown>[], Record<string, unknown>[]][] = [
    [[one], [three]], [[one, two], [two, three]], [[one, one], [three, three]], [[one, two, three], [one, two, three]],
    // The same values written in another way, and a message of another group with a total of its own.
    [[one], [three, copy(three, { total: "3" })]], [[one], [three, { ...three, sequence_number: String(three.sequence_number) }]],
    [[one], [three, copy(three, { initial_transaction_id: Object.fromEntries(Object.entries({ ...group, extra: 1 }).reverse()) })]], [[one], [three, alone, alone]],
  ];
  for (const [before, after_] of cases) {
    for (const b of permutations(before)) {
      for (const a of permutations(after_)) {
        const o = await rig().observe(requestOf("testnet"), table({ [messagePath("testnet")]: two, [BEFORE]: { messages: b }, [AFTER]: { messages: a } }));
        assert.ok(o.status === "resolved");
        assert.deepEqual([o.observation.messageSha3_512, o.observation.messageBytes], [sha3("one-two-three"), 13]);
      }
    }
  }
  // Well-formed rows of another topic are a contradiction and not a malformed copy, also with a sequence number seen before.
  const elsewhere = await rig().observe(requestOf("testnet"), table({ [messagePath("testnet")]: two, [BEFORE]: { messages: [one] }, [AFTER]: { messages: [three, { ...copy(three, { total: 4 }), topic_id: "0.0.1" }] } }));
  assert.deepEqual(elsewhere, { source: "mirror", status: "conflict", reasonCode: "MIRROR_MESSAGE_SCOPE_MISMATCH", observation: null });
});

test("row 36: copies of the named message with different consensus times give no digest; another chunk's time is not compared", async () => {
  const [one, two, three] = PARTS;
  const later = (part: Record<string, unknown>): Record<string, unknown> => ({ ...part, consensus_timestamp: "1700000009.000000000" });
  const run = (before: unknown[], after_: unknown[]) => rig().observe(requestOf("testnet"), table({ [messagePath("testnet")]: two, [BEFORE]: { messages: before }, [AFTER]: { messages: after_ } }));
  for (const rows of permutations([later(two), two, three])) assert.deepEqual(await run([one], rows), INVALID);
  for (const rows of permutations([one, later(two)])) assert.deepEqual(await run(rows, [three]), INVALID);
  for (const rows of [...permutations([two, three]), ...permutations([three, later(three)])]) {
    const o = await run([one], rows);
    assert.ok(o.status === "resolved");
    assert.deepEqual([o.observation.messageSha3_512, o.observation.consensusTimestamp], [sha3("one-two-three"), two.consensus_timestamp]);
  }
});

// ---- Malformed identifiers ----

test("rows 32-33: a sequence number with a fraction is malformed, never rounded to a match or to a contradiction", async () => {
  // Written into the reply as they are: JSON.stringify would round them first.
  const run = (value: string) => rig().observe(requestOf("testnet"), table({ [messagePath("testnet")]: JSON.stringify(row("testnet")).replace('"sequence_number":40256', `"sequence_number":${value}`) }));
  for (const value of ["40256.000000000001", "40256.0000000000000000000001", "402560000000000000001e-16", "1.00000000000000001", '"40256.000000000001"', '"1.00000000000000001"', '" +40256.000000000001 "', "40256.5", "0.99999999999999999999"]) {
    const o = await run(value);
    assert.deepEqual(o, INVALID, value);
    const s = snapshotOf("testnet", locatorOf("testnet"), o);
    assert.ok(s.ok && !s.value.checkedClaims.some((c) => c.startsWith("mirror_")), value);
  }
  for (const value of ["40256", '"40256"', "40256.0", "40256.000", "4.0256e4", "402560E-1"]) assert.equal((await run(value)).status, "resolved", value);
  for (const value of ["1", '"1"', "1.0", "40257", "10e-1"]) assert.deepEqual(await run(value), { source: "mirror", status: "conflict", reasonCode: "MIRROR_MESSAGE_SCOPE_MISMATCH", observation: null }, value);
  // As text, only plain digits are a number: any other notation is malformed, not converted to a match or to a contradiction.
  for (const value of ['"0x9D40"', '"0x1"', '" 40256 "', '"+040256"', '"040256"', '"40256.0"', '"4.0256e+4"']) assert.deepEqual(await run(value), INVALID, value);
  for (const value of ["0", "-40256", "9007199254740993", "1e400", "null", "[40256]", '""', '"x"']) assert.deepEqual(await run(value), INVALID, value);
});

test("rows 33, 36: the other whole numbers of a chunk are not rounded either, in the message or in a window", async () => {
  const [one, two, three] = PARTS;
  const start = copy(three, { initial_transaction_id: { account_id: "0.0.9", nonce: 0, scheduled: false, transaction_valid_start: { seconds: 1700000000, nanos: 1 } } });
  const run = (first: string, last: string) => rig().observe(requestOf("testnet"), table({ [messagePath("testnet")]: first, [BEFORE]: { messages: [one] }, [AFTER]: `{"messages":[${last}]}` }));
  const [m, w, g] = [JSON.stringify(two), JSON.stringify(three), JSON.stringify(start)];
  const swap = (text: string, name: string, from: string, to: string): string => { assert.ok(text.includes(`"${name}":${from}`)); return text.replace(`"${name}":${from}`, `"${name}":${to}`); };
  for (const [first, last] of [[m, w], [m, g], [swap(m, "total", "3", "3.0"), swap(w, "number", "3", "30e-1")]] as const) assert.equal((await run(first, last)).status, "resolved", last);
  const bad: [string, string][] = [
    [swap(m, "number", "2", "2.0000000000000001"), w], [swap(m, "total", "3", "3.0000000000000001"), w], [swap(m, "nonce", "0", "1e-400"), w],
    [m, swap(w, "sequence_number", "40257", "40257.000000000001")], [m, swap(w, "number", "3", "3.0000000000000001")], [m, swap(w, "total", "3", "3.0000000000000001")], [m, swap(w, "total", "3", '"3.0000000000000001"')],
    [swap(m, "nonce", "0", "false"), w], [m, swap(w, "nonce", "0", "[]")], [swap(m, "total", "3", '"0x3"'), w],
    [m, swap(w, "nonce", "0", "1e-400")], [m, swap(g, "seconds", "1700000000", "1700000000.00000001")], [m, swap(g, "nanos", "1", "1.00000000000000001")],
  ];
  for (const [first, last] of bad) assert.deepEqual(await run(first, last), INVALID, `${first} ${last}`);
});

test("rows 38-39: a transaction ID that is not text is malformed: no success, no failed transaction and no second match", async () => {
  const n = "testnet";
  const tx = { transactionId: CASES[n].tx };
  const id = CASES[n].txPath;
  const run = (transactions: unknown[]) => rig().observe(requestOf(n, tx), table({ [messagePath(n)]: row(n), [txPath(n)]: { transactions } }));
  for (const result of ["SUCCESS", "INVALID_TOPIC_ID"]) {
    for (const transaction_id of [[id], [[id]], [CASES[n].tx], [], {}, { id }, 1, true]) {
      for (const rows of [[txRow(n, { transaction_id, result })], [txRow(n, { result }), txRow(n, { transaction_id, result })], [txRow(n, { transaction_id, result }), txRow(n, { result })]]) {
        const o = await run(rows);
        assert.deepEqual(o, INVALID, JSON.stringify(rows));
        const s = snapshotOf(n, locatorOf(n, tx), o);
        assert.ok(s.ok && !s.value.checkedClaims.some((c) => c.startsWith("mirror_")));
      }
    }
    // Both written forms still match, also next to a row that names no transaction.
    for (const transaction_id of [id, CASES[n].tx]) {
      const o = await run([txRow(n, { transaction_id: null }), txRow(n, { transaction_id: undefined }), txRow(n, { transaction_id, result })]);
      assert.deepEqual([o.status, o.reasonCode], result === "SUCCESS" ? ["resolved", null] : ["conflict", "MIRROR_TRANSACTION_FAILED"]);
    }
  }
});

// ---- Negative outcomes ----

test("rows 14, 32-39, 53: each failure keeps the verifier's status and code, has no facts, and ends the reading", async () => {
  const n = "testnet";
  const tx = { transactionId: CASES[n].tx };
  const status = (code: number) => (x: Call): void => { reply(x, null, code); };
  const big = (x: Call): void => { x.respond(200, JSON_TYPE); x.data(new Uint8Array(MIRROR_LIMITS.responseBytes + 1)); };
  const message: [string, unknown, string, string][] = [
    ["404", status(404), "unavailable", "MIRROR_MESSAGE_NOT_FOUND"], ["429", status(429), "unavailable", "MIRROR_RATE_LIMITED"], ["503", status(503), "unavailable", "MIRROR_HTTP_UNAVAILABLE"],
    ["redirect", status(302), "unavailable", "MIRROR_HTTP_UNAVAILABLE"], ["no content", status(204), "unavailable", "MIRROR_RESPONSE_INVALID"], ["too large", big, "unavailable", "MIRROR_RESPONSE_TOO_LARGE"],
    ["reset", (x: Call) => { x.error("ECONNRESET"); }, "unavailable", "MIRROR_TRANSPORT_UNAVAILABLE"], ["TLS", (x: Call) => { x.connect(); x.error("CERT_HAS_EXPIRED"); }, "unavailable", "MIRROR_TRANSPORT_UNAVAILABLE"],
    ["gzip", (x: Call) => { reply(x, row(n), 200, { ...JSON_TYPE, "content-encoding": "gzip" }); }, "unavailable", "MIRROR_TRANSPORT_UNAVAILABLE"],
    ["not JSON", "<html>", "unavailable", "MIRROR_RESPONSE_INVALID"], ["wrong media type", (x: Call) => { reply(x, row(n), 200, { "content-type": "text/html" }); }, "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["duplicate key", JSON.stringify(row(n)).replace('"chunk_info":null', '"chunk_info":null,"message":"YWJj"'), "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["array", [row(n)], "unavailable", "MIRROR_RESPONSE_INVALID"], ["no message", row(n, { message: undefined }), "unavailable", "MIRROR_RESPONSE_INVALID"], ["bad base64", row(n, { message: "YWJ" }), "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["bad timestamp", row(n, { consensus_timestamp: "yesterday" }), "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["other sequence", row(n, { sequence_number: 1 }), "conflict", "MIRROR_MESSAGE_SCOPE_MISMATCH"], ["other topic", row(n, { topic_id: "0.0.1" }), "conflict", "MIRROR_MESSAGE_SCOPE_MISMATCH"],
    ["other sequence, bad timestamp", row(n, { sequence_number: 1, consensus_timestamp: "x" }), "unavailable", "MIRROR_RESPONSE_INVALID"],
  ];
  const transaction: [string, unknown, string, string][] = [
    ["404", status(404), "unavailable", "MIRROR_TRANSACTION_NOT_FOUND"], ["429", status(429), "unavailable", "MIRROR_RATE_LIMITED"], ["no list", {}, "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["none matches", { transactions: [txRow("mainnet")] }, "unavailable", "MIRROR_RESPONSE_INVALID"], ["two match", { transactions: [txRow(n), txRow(n)] }, "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["failed", { transactions: [txRow(n, { result: "INVALID_TOPIC_ID" })] }, "conflict", "MIRROR_TRANSACTION_FAILED"],
    ["failed, bad timestamp", { transactions: [txRow(n, { result: "INVALID_TOPIC_ID", consensus_timestamp: "x" })] }, "unavailable", "MIRROR_RESPONSE_INVALID"],
    ["no result", { transactions: [txRow(n, { result: null })] }, "unavailable", "MIRROR_RESPONSE_INVALID"],
  ];
  for (const [replies, reads] of [[message, 1], [transaction, 2]] as const) {
    for (const [name, answer, st, reasonCode] of replies) {
      const r = rig();
      const o = await r.observe(requestOf(n, tx), table(reads === 1 ? { [messagePath(n)]: answer } : { [messagePath(n)]: row(n), [txPath(n)]: answer }));
      assert.deepEqual(o, { source: "mirror", status: st, reasonCode, observation: null }, name);
      assert.deepEqual([r.calls.length, r.pauses], [reads, name === "429" ? [60_000] : []], name);
      isIdle(r);
      const s = snapshotOf(n, locatorOf(n, tx), o);
      assert.ok(s.ok, name);
      assert.equal(s.value.checkedClaims.some((c) => c.startsWith("mirror_")), false, name);
      assert.equal(s.value.explorer.status, "resolved");
    }
  }
});

test("row 37: a malformed transaction reference is the verifier's finding, and no lookup is made for it", async () => {
  for (const transactionId of ["not-a-transaction", "0.0.5@1", "0.0.5@1.1/../../accounts", "x".repeat(256)]) {
    const r = rig();
    const o = await r.observe(requestOf("testnet", { transactionId }), table({ [messagePath("testnet")]: row("testnet") }));
    assert.deepEqual(o, { source: "mirror", status: "unavailable", reasonCode: "MIRROR_REFERENCE_INVALID", observation: null });
    assert.equal(r.calls.length, 1);
    assert.ok(snapshotOf("testnet", locatorOf("testnet", { transactionId }), o).ok);
  }
});

test("a chunk window that fails names the outcome, and the other one is stopped", async () => {
  for (const [answer, reasonCode] of [[(x: Call) => { reply(x, null, 429, { "Retry-After": "90" }); }, "MIRROR_RATE_LIMITED"], [(x: Call) => { reply(x, "x"); }, "MIRROR_RESPONSE_INVALID"]] as const) {
    const { r, result } = await begun(new AbortController().signal, PARTS[1], { transactionId: CASES.testnet.tx });
    assert.equal(r.live.requests, 2);
    answer(r.calls[2] as Call);
    assert.deepEqual(await result, { source: "mirror", status: "unavailable", reasonCode, observation: null });
    assert.equal(r.calls[1]?.destroyed(), true);
    isIdle(r);
    await tick();
    assert.equal(r.calls.length, 3);
    assert.deepEqual(r.pauses, reasonCode === "MIRROR_RATE_LIMITED" ? [90_000] : []);
  }
});

// ---- What is not read at all ----

test("rows 30-31: a publication that is not a message of exactly this version is skipped or refused, with no lookup", async () => {
  const none = { topicId: null, sequenceNumber: null, messageId: null };
  for (const [over, reasonCode] of [[{ entityKind: "dataset", entityId: "aaaaaaaa-1111-4222-8333-444444444444" }, "DATASET_ONLY_PUBLICATION"], [{ ...none, transactionId: CASES.testnet.tx }, "MESSAGE_LOCATOR_UNAVAILABLE"]] as const) {
    const r = rig();
    const o = await r.observer.observe(requestOf("testnet", over), new AbortController().signal);
    assert.deepEqual([o, r.log, r.clock.set_, r.gate.asked], [{ source: "mirror", status: "not_attempted", reasonCode, observation: null }, [], [], 0]);
    assert.ok(snapshotOf("testnet", locatorOf("testnet", over), o).ok);
  }
  const good = requestOf("testnet");
  const bad: unknown[] = [
    ...[
      { network: "mainnet" }, { network: "previewnet" }, { entityKind: "merkle_root" }, { entityId: "2b111111-2222-4333-8444-55555555555f" }, { entityId: null }, { topicId: null }, { sequenceNumber: null }, { messageId: null },
      { topicId: "0.0.0123", messageId: `${CASES.testnet.seq}@0.0.0123` }, { topicId: "0.0.5/messages/1?x=", messageId: `${CASES.testnet.seq}@0.0.5/messages/1?x=` }, { topicId: `0.0.${"9".repeat(64)}` },
      { sequenceNumber: 0, messageId: `0@${CASES.testnet.topic}` }, { sequenceNumber: 1.5, messageId: `1.5@${CASES.testnet.topic}` }, { sequenceNumber: "40256" }, { sequenceNumber: 2 ** 53, messageId: `${2 ** 53}@${CASES.testnet.topic}` },
      { messageId: `40257@${CASES.testnet.topic}` }, { transactionId: "" }, { transactionId: "x".repeat(257) }, { transactionId: 5 },
    ].map((over) => requestOf("testnet", over)),
    { ...good, ref: { ...good.ref, network: "mainnet" } }, { ...good, ref: { ...good.ref, datasetVersionId: "2b111111-2222-4333-8444-55555555555f" } }, { ...good, ref: { ...good.ref, datasetKey: "metrics" } },
    { ...good, ref: null }, { ...good, publication: null }, {}, null,
    { ref: good.ref, get publication() { throw new Error("SECRET"); } },
  ];
  for (const request of bad) {
    const r = rig();
    await stopsAs(r.observer.observe(request as C.PublicationObservationRequest, new AbortController().signal), "scope_invalid");
    assert.deepEqual([r.log, r.clock.set_, r.gate.asked], [[], [], 0]);
  }
});

const DETAIL = {
  hedera_network: "testnet", dataset_key: "demo", dataset_id: "aaaaaaaa-1111-4222-8333-444444444444", dataset_version_id: V, visibility: "public", display_name: null, version: 1,
  dataset_fingerprint: "a".repeat(128), manifest_hash: "b".repeat(128), is_disabled: false, publication_version_visibility: "public",
  publication_version_topic_id: CASES.testnet.topic, publication_version_sequence_number: String(CASES.testnet.seq), publication_version_message_id: `${CASES.testnet.seq}@${CASES.testnet.topic}`,
  publication_version_transaction_id: null, publication_dataset_visibility: "public", publication_dataset_topic_id: "0.0.124",
  publication_dataset_sequence_number: "8", publication_dataset_message_id: "8@0.0.124", publication_dataset_transaction_id: null,
};
const NO_VERSION = { publication_version_topic_id: null, publication_version_sequence_number: null, publication_version_message_id: null };

test("rows 25-31: from Explorer's reply to the Mirror: incomplete, disabled, stale and conflicting replies never lead to a Mirror read", async () => {
  // The order N6C will compose: resolve with the accepted client, and observe only what it resolved.
  const run = async (detail: object) => {
    const r = rig();
    const client = C.createExplorerDatasetClient({ transport: createExplorerHttpTransport(r.deps), clock: { now: () => "2026-12-28T00:00:00.000Z" }, networks: { testnet: true } });
    assert.ok(client.ok);
    const whole = client.value.resolvePublication(refOf("testnet")).then(async (e) => ({
      e, m: e.kind === "publication_resolution" ? await r.observer.observe({ ref: e.observation.ref, publication: e.observation.publication }, new AbortController().signal) : null,
    }));
    const { e, m } = await drive(r, whole, (path, x) => {
      if (x.options.host === "explorer.veraanchor.com") reply(x, detail, 200, { ...JSON_TYPE, "x-hedera-network": "testnet" });
      else table({ [messagePath("testnet")]: row("testnet") })(path, x);
    });
    isIdle(r);
    return { e, m, hosts: r.calls.map((x) => x.options.host) };
  };
  const ok = await run(DETAIL);
  assert.deepEqual([ok.e.kind, ok.m?.status, ok.hosts], ["publication_resolution", "resolved", ["explorer.veraanchor.com", CASES.testnet.host]]);
  const cases: [object, string][] = [
    [{ ...DETAIL, ...NO_VERSION }, "version_publication_unavailable"],
    [{ ...DETAIL, ...NO_VERSION, publication_dataset_topic_id: null, publication_dataset_sequence_number: null, publication_dataset_message_id: null }, "publication_unavailable"],
    [{ ...DETAIL, is_disabled: true }, "public_scope_denied"], [{ ...DETAIL, visibility: "private" }, "public_scope_denied"],
    [{ ...DETAIL, dataset_version_id: "2b111111-2222-4333-8444-55555555555f" }, "active_version_changed"],
    [{ ...DETAIL, hedera_network: "mainnet" }, "response_network_mismatch"], [{ ...DETAIL, dataset_key: "Demo" }, "dataset_key_mismatch"],
  ];
  for (const [detail, reason] of cases) {
    const { e, m, hosts } = await run(detail);
    assert.deepEqual([(e as { reasonCode?: string }).reasonCode, m, hosts], [reason, null, ["explorer.veraanchor.com"]], reason);
  }
});

test("row 43: the request is copied once: changing it afterwards changes nothing", async () => {
  const r = rig();
  const request = { ref: { ...refOf("testnet") }, publication: { ...locatorOf("testnet") } } as { ref: C.DatasetRef; publication: Record<string, unknown> };
  const result = r.observer.observe(request as unknown as C.PublicationObservationRequest, new AbortController().signal);
  Object.assign(request.publication, { network: "mainnet", topicId: "0.0.1", sequenceNumber: 1 });
  const o = await drive(r, result, table({ [messagePath("testnet")]: row("testnet") }));
  assert.equal(o.status, "resolved");
});

// ---- Cancellation and time ----

test("row 59: a cancellation rejects at once in every phase, is never a source outcome, and stops the work itself", async () => {
  const stages: [string, unknown, number][] = [["message", null, 1], ["windows", PARTS[1], 3], ["transaction", row("testnet"), 2]];
  for (const [stage, first, calls] of stages) {
    for (const reach of ["connect", "headers", "body"] as const) {
      const ctl = new AbortController();
      let run: Awaited<ReturnType<typeof begun>>;
      if (first === null) {
        const r = rig();
        run = { r, result: r.observer.observe(requestOf("testnet"), ctl.signal) };
        run.result.catch(() => {});
        await tick();
      } else run = await begun(ctl.signal, first, { transactionId: CASES.testnet.tx });
      const { r, result } = run;
      assert.equal(r.calls.length, calls, stage);
      const live = r.calls.at(-1) as Call;
      if (reach === "headers") live.secure();
      if (reach === "body") { live.respond(200, JSON_TYPE); live.data(Buffer.from("{")); }
      ctl.abort();
      isIdle(r);
      await stopsAs(result, "cancelled", `${stage} ${reach}`);
      // Whatever arrives late starts nothing.
      live.end();
      live.close();
      for (let i = 0; i < 5; i++) await tick();
      assert.equal(r.calls.length, calls, stage);
      assert.equal(getEventListeners(ctl.signal, "abort").length, 0);
    }
  }
  const early = rig();
  await stopsAs(early.observer.observe(requestOf("testnet"), AbortSignal.abort()), "cancelled");
  await stopsAs(early.observer.observe(requestOf("testnet", { entityKind: "dataset" }), AbortSignal.abort()), "cancelled");
  assert.deepEqual([early.log, early.clock.set_], [[], []]);
});

test("row 59: a cancellation between two reads wins over a reply that has just arrived", async () => {
  for (const last of [false, true]) {
    const ctl = new AbortController();
    const r = rig();
    const result = r.observer.observe(requestOf("testnet", last ? {} : { transactionId: CASES.testnet.tx }), ctl.signal);
    result.catch(() => {});
    await tick();
    reply(r.calls[0] as Call, row("testnet"));
    ctl.abort();
    await stopsAs(result, "cancelled");
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(r.calls.length, 1);
    isIdle(r);
  }
});

test("row 58: one read has 3,000 ms, body included. The end of that time is an unavailable source, without a second try", async () => {
  for (const reach of [() => {}, (x: Call) => { x.respond(200, JSON_TYPE); x.data(Buffer.from("{")); }]) {
    const r = rig();
    const result = r.observer.observe(requestOf("testnet"), new AbortController().signal);
    await tick();
    reach(r.calls[0] as Call);
    r.clock.advance(2999);
    await tick();
    assert.equal(r.live.requests, 1);
    r.clock.advance(1);
    assert.deepEqual(await result, { source: "mirror", status: "unavailable", reasonCode: "MIRROR_TRANSPORT_UNAVAILABLE", observation: null });
    isIdle(r);
    assert.equal(r.calls.length, 1);
  }
});

test("row 58: the whole observation has 10,000 ms by the clock: a later reply is dropped and no read follows", async () => {
  for (const [t, ends] of [[9999, false], [10_000, true], [10_001, true], [Number.NaN, true]] as const) {
    const r = rig();
    r.clock.t = 500;
    const result = r.observer.observe(requestOf("testnet"), new AbortController().signal);
    result.catch(() => {});
    await tick();
    assert.deepEqual(r.clock.set_, [10_000, 3000]);
    // The process was busy: the time has passed and no timer has run. The read is over as well.
    r.clock.t = 500 + t;
    reply(r.calls[0] as Call, row("testnet"));
    if (ends) await stopsAs(result, "deadline_exceeded", String(t));
    else assert.equal((await result as { reasonCode: string }).reasonCode, "MIRROR_TRANSPORT_UNAVAILABLE");
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(r.calls.length, 1);
    isIdle(r);
  }
  // The timer, with a read under way that has time left itself.
  const { r, result } = await begun(new AbortController().signal, PARTS[1]);
  const late = r.calls[2] as Call;
  const [timer] = [...r.clock.timers.values()].filter((x) => x.at === 10_000);
  assert.ok(timer !== undefined);
  r.clock.t = 10_000;
  timer.fn();
  await stopsAs(result, "deadline_exceeded");
  assert.deepEqual([late.destroyed(), r.live.requests, r.calls.length], [true, 0, 3]);
  // An unreadable clock leaves no time, and a clock that throws is a fault. Neither reads anything.
  const blind = rig();
  blind.clock.t = Number.NaN;
  await stopsAs(blind.observer.observe(requestOf("testnet"), new AbortController().signal), "deadline_exceeded");
  const broken = mirrorRig();
  const observer = createMirrorObserver({ ...broken.deps, scheduler: { ...broken.clock, now: () => { throw new Error("SECRET"); } } });
  await stopsAs(observer.observe(requestOf("testnet"), new AbortController().signal), "verifier_failed");
  assert.deepEqual([blind.log, broken.log], [[], []]);
});

test("row 58: with every timer late, no read starts at or after 10,000 ms, whichever reply came before it", async () => {
  const tx = { transactionId: CASES.testnet.tx };
  const windows = { [BEFORE]: { messages: [PARTS[0]] }, [AFTER]: { messages: [PARTS[2]] } };
  const replies: Record<string, unknown> = { ...windows, [txPath("testnet")]: { transactions: [txRow("testnet")] } };
  // The reads before the stop, what the message was, and how many reads come next.
  for (const [name, first, before, next] of [["transaction", row("testnet"), 1, 1], ["windows", PARTS[1], 1, 2], ["transaction after windows", PARTS[1], 3, 1]] as const) {
    for (const [t, ends] of [[9999, false], [10_000, true], [10_001, true]] as const) {
      const r = rig();
      const result = r.observer.observe(requestOf("testnet", tx), new AbortController().signal);
      result.catch(() => {});
      await tick();
      r.clock.t = 2999;
      reply(r.calls[0] as Call, first);
      if (before === 3) {
        r.clock.t = 4500;
        await tick();
        r.clock.t = 7499;
        for (const x of r.calls.slice(1)) reply(x, replies[x.options.path]);
      }
      // The last reply is in and nobody has looked at it yet. No timer runs in this test.
      r.clock.t = t;
      const asked = r.gate.asked;
      const log = r.log.length;
      await tick();
      assert.deepEqual([r.calls.length, r.live.requests], ends ? [before, 0] : [before + next, next], `${name} ${t}`);
      if (ends) {
        await stopsAs(result, "deadline_exceeded", `${name} ${t}`);
        for (let i = 0; i < 5; i++) await tick();
        assert.deepEqual([r.calls.length, r.gate.asked, r.log.length], [before, asked, log]);
      } else {
        for (let i = before; i < r.calls.length; i++) { const x = r.calls[i] as Call; reply(x, replies[x.options.path]); await tick(); }
        assert.equal((await result).status, "resolved", name);
      }
      isIdle(r);
    }
  }
});

test("row 58: a later read starts no lookup at or after 10,000 ms, whatever making its resolver or its first lookup took", async () => {
  for (const step of ["resolver", "A"] as const) {
    for (const [at, ends] of [[9999, false], [10_000, true], [10_001, true]] as const) {
      const label = `${step} ${at}`;
      const r = mirrorRig();
      // Each lookup of the second read, with the time at which it was started. No timer runs in this test.
      const started: [string, number][] = [];
      let made = 0;
      const net = { ...r.net, resolver: () => {
        const d = r.net.resolver();
        if (++made === 1) return d;
        if (step === "resolver") r.clock.t = at;
        return {
          ...d,
          resolve4: (host: string) => { started.push(["A", r.clock.t]); const a = d.resolve4(host); if (step === "A") r.clock.t = at; return a; },
          resolve6: (host: string) => { started.push(["AAAA", r.clock.t]); return d.resolve6(host); },
        };
      } };
      const result = createMirrorObserver({ ...r.deps, net }).observe(requestOf("testnet", { transactionId: CASES.testnet.tx }), new AbortController().signal);
      result.catch(() => {});
      await tick();
      r.clock.t = 2000;
      reply(r.calls[0] as Call, row("testnet"));
      r.clock.t = 9999;
      await tick();
      assert.deepEqual([started, r.calls.length], ends ? [step === "A" ? [["A", 9999]] : [], 1] : [[["A", 9999], ["AAAA", 9999]], 2], label);
      if (ends) await stopsAs(result, "deadline_exceeded", label);
      else {
        reply(r.calls[1] as Call, { transactions: [txRow("testnet")] });
        assert.equal((await result).status, "resolved", label);
      }
      isIdle(r);
    }
  }
});

test("rows 58-59: at the end of the time a cancellation still comes first, and a second window that has started is stopped", async () => {
  for (const cancel of [true, false]) {
    const ctl = new AbortController();
    const r = rig();
    const result = r.observer.observe(requestOf("testnet"), ctl.signal);
    result.catch(() => {});
    await tick();
    reply(r.calls[0] as Call, PARTS[1]);
    r.clock.t = 9000;
    await tick();
    assert.equal(r.live.requests, 2);
    r.clock.t = 10_000;
    if (cancel) ctl.abort();
    reply(r.calls[1] as Call, { messages: [PARTS[0]] });
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual([r.calls[2]?.destroyed(), r.calls.length], [true, 3]);
    isIdle(r);
    await stopsAs(result, cancel ? "cancelled" : "deadline_exceeded");
  }
});

// ---- Local refusals ----

test("rows 54, 57: a refusal of the transport is never reported as the source's word", async () => {
  const held = rig();
  held.gate.open = false;
  await stopsAs(held.observer.observe(requestOf("testnet"), new AbortController().signal), "rate_limited");
  assert.deepEqual(held.log, []);
  // Held back after a 429 that another call got while this one was between two reads.
  const between = rig();
  await stopsAs(between.observe(requestOf("testnet", { transactionId: CASES.testnet.tx }), (_p, x) => { between.gate.open = false; reply(x, row("testnet")); }), "rate_limited");
  assert.equal(between.calls.length, 1);
  const wide = rig();
  const fill = (value: unknown): string => { const t = JSON.stringify(value); return t + " ".repeat(MIRROR_LIMITS.responseBytes - t.length); };
  await stopsAs(wide.observe(requestOf("testnet"), table({ [messagePath("testnet")]: fill(PARTS[1]), [BEFORE]: fill({ messages: [PARTS[0]] }), [AFTER]: fill({ messages: [PARTS[2]] }) })), "operation_limit");
  isIdle(wide);
});

test("rows 16, 65: what a host throws is nowhere in the outcome", async () => {
  for (const part of ["resolver", "agent", "request"] as const) {
    const r = mirrorRig();
    const observer = createMirrorObserver({ ...r.deps, net: { ...r.net, [part]: () => { throw new Error("SECRET /home/x"); } } });
    assert.deepEqual(await observer.observe(requestOf("testnet"), new AbortController().signal), { source: "mirror", status: "unavailable", reasonCode: "MIRROR_TRANSPORT_UNAVAILABLE", observation: null });
    isIdle(r);
  }
});

test("row 41: a result the published verifier would not give is refused, never repaired", async () => {
  type Out = Awaited<ReturnType<typeof resolveHederaPublicationV1>>;
  const p = locatorOf("testnet", { transactionId: CASES.testnet.tx }) as Parameters<typeof toOutcome>[1]["publication"];
  const scope = { ref: refOf("testnet"), publication: p };
  const good = await resolveHederaPublicationV1(
    { fetch_impl: (url) => Promise.resolve(new Response(JSON.stringify(String(url).includes("/transactions/") ? { transactions: [txRow("testnet")] } : row("testnet")))) },
    { hedera_network: "testnet", entity_kind: "dataset_version", entity_id: V, transaction_id: p.transactionId, message_id: p.messageId, topic_id: p.topicId, sequence_number: p.sequenceNumber },
    { kind: "dataset", id: "demo", hedera_network: "testnet" },
  );
  const o = good.observation;
  assert.ok(o !== null && toOutcome(good, scope)?.status === "resolved");
  const fact = (key: string, value: unknown) => o.facts.map((f) => (f.key === key ? { key, state: "available", value } : f));
  const bad: unknown[] = [
    { ...good, observation: null }, { ...good, reason_code: "MIRROR_RATE_LIMITED" }, { ...good, status: "not_found" }, { ...good, status: "unavailable" },
    { status: "unavailable", reason_code: null, observation: null }, { status: "unavailable", reason_code: "MIRROR_TRANSACTION_FAILED", observation: null }, { status: "conflict", reason_code: "MIRROR_RATE_LIMITED", observation: null },
    { status: "unavailable", reason_code: "MIRROR_MESSAGE_LOCATOR_UNAVAILABLE", observation: null }, { status: "invalid", reason_code: "MIRROR_RESPONSE_INVALID", observation: null }, { status: "conflict", reason_code: "SECRET", observation: null },
    ...[
      { source: "public_record" }, { resolver_id: "other" }, { subject: { ...o.subject, hedera_network: "mainnet" } }, { subject: { ...o.subject, id: "Demo" } }, { subject: { ...o.subject, kind: "ingest" } },
      { facts: o.facts.slice(1) }, { facts: [...o.facts, o.facts[0]] }, { facts: [...o.facts, { key: "message", state: "available", value: "YWJj" }] }, { facts: o.facts.map((f, i) => (i === 2 ? { key: f.key, state: "unavailable" } : f)) },
      { facts: fact("hedera.topic_id", "0.0.1") }, { facts: fact("hedera.sequence_number", 1) }, { facts: fact("publication.message_sha3_512", 1) }, { facts: fact("publication.message_bytes", "3") },
      { facts: fact("hedera.consensus_timestamp_exact", null) }, { facts: fact("hedera.transaction_id", CASES.mainnet.tx) }, { facts: o.facts.filter((f) => f.key !== "hedera.transaction_id") }, { facts: fact("hedera.transaction_consensus_timestamp_exact", 1) },
    ].map((over) => ({ ...good, observation: { ...o, ...over } })),
  ];
  for (const out of bad) assert.equal(toOutcome(out as Out, scope), null, JSON.stringify(out).slice(0, 300));
  // Facts about a transaction that the publication does not name.
  assert.equal(toOutcome(good, { ref: refOf("testnet"), publication: { ...p, transactionId: null } }), null);
});
