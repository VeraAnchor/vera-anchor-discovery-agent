import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicationObservation, DEFAULT_CAPABILITIES } from "../src/index.ts";
import { assertNoLeak, current, eligible, harness, jsonHeaders, nullGroup, page, ref, searchInput, T } from "./explorer-fixtures.ts";
import type { Reply } from "./explorer-fixtures.ts";
import { D, explorerResolved, isDeepFrozen, V, versionLocator, W } from "./fixtures.ts";

const gate = (status: string, reasonCode: string) => ({ kind: "source", source: "explorer", layer: "client_gate", status, reasonCode });
const client = (status: string, reasonCode: string) => ({ kind: "client", status, reasonCode, missing: [] });
const invalid = (code: string, field: string | null) => ({ ok: false, error: { code, field } });

const observation = () => ({
  kind: "publication_observation", source: "explorer", mode: "active_version_snapshot",
  ref: { type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V },
  datasetId: D, version: 1, datasetFingerprint: "a".repeat(128), manifestHash: null,
  publication: {
    network: "testnet", entityKind: "dataset_version", entityId: V, topicId: "0.0.123", sequenceNumber: 7,
    messageId: "7@0.0.123", transactionId: null,
  },
  check: "not_independently_checked",
  uncheckedClaims: ["dataset_contents", "plaintext", "ownership", "scientific_validity", "message_dataset_binding",
    "transaction_message_binding", "consensus_authenticity", "policy_approval", "dataset_verification"],
  limitations: ["explorer_claims_only", "active_version_snapshot", "not_historical_resolution", "origin_unauthenticated",
    "freshness_unknown", "no_mirror_observation", "no_policy_authority"],
});

async function observe(reply: Reply, over: Record<string, unknown> = {}) {
  const h = harness(reply);
  const r = await h.client.resolvePublication(ref(over));
  assert.equal(h.calls.length, 1, "exactly one GET, no follow-on read");
  assertNoLeak(r);
  assert.ok(isDeepFrozen(r));
  return r;
}
// Raw JSON text, so number tokens reach the client exactly as written.
const withSequence = (token: string) => JSON.stringify({ ...eligible(), publication_version_message_id: null })
  .replace("\"publication_version_sequence_number\":\"7\"", `"publication_version_sequence_number":${token}`);

test("valid detail yields the normalized observation with the receipt outside it", async () => {
  const r = await observe({ body: eligible() });
  assert.deepEqual(r, { kind: "publication_resolution", observation: observation(), receipt: { source: "explorer", receivedAt: T } });
  if (r.kind !== "publication_resolution") return assert.fail(r.kind);
  assert.equal(JSON.stringify(r.observation), JSON.stringify(observation()), "field order is part of the contract");

  const full = await observe({ body: { ...eligible(), manifest_hash: "b".repeat(128), publication_version_transaction_id: "0.0.9-1700000000-1" } });
  if (full.kind !== "publication_resolution") return assert.fail(full.kind);
  assert.equal(full.observation.manifestHash, "b".repeat(128));
  assert.equal(full.observation.publication.transactionId, "0.0.9-1700000000-1", "Explorer's spelling is kept");
});

test("requested and upstream network must match; a network is always explicit", async () => {
  assert.deepEqual(await observe({ body: eligible("mainnet") }), gate("conflict", "response_network_mismatch"));
  assert.deepEqual(await observe({ body: eligible(), headers: jsonHeaders("mainnet") }), gate("conflict", "network_header_mismatch"));
  const h = harness({ body: eligible() }, { mainnet: true });
  const { network: _, ...noNetwork } = ref();
  assert.deepEqual(await h.client.resolvePublication(noNetwork), { kind: "invalid_input", error: { code: "network_required", field: "network" } });
  assert.deepEqual(await h.client.resolvePublication(ref()), client("denied", "network_disabled"));
  assert.equal(h.calls.length, 0);
});

test("missing enabled state stays unavailable; disabled is denied", async () => {
  assert.deepEqual(await observe({ body: current() }), gate("unavailable", "enabled_state_unavailable"));
  assert.deepEqual(await observe({ body: { ...eligible(), is_disabled: true } }), client("denied", "public_scope_denied"));
});

test("locator numbers are judged on their original text, never rounded", async () => {
  for (const token of ["9007199254740992", "9007199254740993", "7.0", "7e0", "7.0000000000000000001", "-7", "0", "1e400", "\"07\"", "\" 7\"", "true", "[7]"]) {
    assert.deepEqual(await observe({ body: withSequence(token) }), gate("unavailable", "response_invalid"), token);
  }
  for (const token of ["9007199254740991", "\"9007199254740991\""]) {
    const r = await observe({ body: withSequence(token) });
    if (r.kind !== "publication_resolution") return assert.fail(token);
    assert.equal(r.observation.publication.sequenceNumber, 9007199254740991);
    assert.equal(r.observation.publication.messageId, "9007199254740991@0.0.123");
  }
  assert.deepEqual(await observe({ body: { ...eligible(), publication_version_topic_id: "0.0.0123" } }), gate("unavailable", "response_invalid"));
});

test("another active version is never substituted and historical versions are not looked up", async () => {
  const stale = client("stale_reference", "active_version_changed");
  assert.deepEqual(await observe({ body: { ...eligible(), dataset_version_id: W, version: 2 } }), stale);
  // Requesting a version that was superseded: one active read, no versions route, no facts about the active version.
  const h = harness({ body: eligible() });
  const r = await h.client.resolvePublication(ref({ datasetVersionId: W }));
  assert.deepEqual(r, stale);
  assert.deepEqual(h.calls.map((c) => c.request.url), ["https://explorer.veraanchor.com/v1/datasets/demo?network=testnet"]);
  assert.equal(JSON.stringify(r).includes(V), false);
  // No wording of the request asks for "latest" or for history.
  for (const over of [{ datasetVersionId: "latest" }, { datasetVersionId: "1" }, { version: 1 }, { historical: true }]) {
    const n = harness({ body: eligible() });
    assert.equal((await n.client.resolvePublication(ref(over))).kind, "invalid_input");
    assert.equal(n.calls.length, 0);
  }
  assert.deepEqual(await observe({ status: 404, body: {} }), gate("not_found", "active_manifest_not_found"));
});

test("ambiguous or partial publication identity gives no observation", async () => {
  const unavailable = gate("unavailable", "response_invalid");
  assert.deepEqual(await observe({ body: { ...eligible(), publication_version_message_id: "8@0.0.123" } }), unavailable);
  assert.deepEqual(await observe({ body: { ...eligible(), publication_version_sequence_number: null } }), unavailable);
  assert.deepEqual(await observe({ body: { ...eligible(), publication_dataset_message_id: "9@0.0.124" } }), unavailable, "the unused group counts");
  const twice = JSON.stringify(eligible()).replace(/}$/, `,"dataset_version_id":"${W}"}`);
  assert.deepEqual(await observe({ body: twice }), { kind: "transport", failure: "json_invalid", retryable: false });

  assert.deepEqual(await observe({ body: { ...eligible(), ...nullGroup("version") } }), client("incomplete", "version_publication_unavailable"));
  assert.deepEqual(await observe({ body: { ...eligible(), ...nullGroup("version"), ...nullGroup("dataset") } }), client("incomplete", "publication_unavailable"));
  assert.deepEqual(
    await observe({ body: { ...eligible(), ...nullGroup("version"), publication_version_transaction_id: "0.0.9@1700000000.000000001" } }),
    client("incomplete", "message_locator_unavailable"),
  );
});

test("every failure matches resolve, in class and precedence", async () => {
  const replies: Reply[] = [
    { body: current() }, { body: { ...eligible(), dataset_key: "Demo" } }, { body: { ...eligible(), dataset_version_id: null } },
    { body: { ...eligible(), hedera_network: "mainnet", dataset_key: "Demo", dataset_version_id: W } },
    { body: { ...current(), dataset_version_id: W } }, { body: { ...eligible(), visibility: "private", dataset_version_id: W } },
    { body: { ...eligible(), dataset_version_id: W, publication_version_message_id: "x" } }, { body: "[]" }, { body: "{" },
    { status: 404 }, { status: 429 }, { status: 500 }, { redirected: true, body: eligible() }, { headers: [], body: eligible() },
  ];
  for (const reply of replies) {
    const r = await observe(reply);
    assert.notEqual(r.kind, "publication_resolution");
    assert.deepEqual(r, await harness(reply).client.resolve(ref()));
  }
});

test("search results stay unchecked and are not accepted as an observation source", async () => {
  const s = await harness({ body: page() }).client.search(searchInput());
  if (s.kind !== "search_results") return assert.fail(s.kind);
  const candidate = s.candidates[0];
  assert.equal(s.check, "not_independently_checked");
  assert.equal(candidate?.check, "not_independently_checked");
  assert.deepEqual(createPublicationObservation({ ref: candidate?.ref, explorer: candidate }), invalid("unknown_field", "explorer"));
  assert.deepEqual(createPublicationObservation({ ref: candidate?.ref, explorer: s }), invalid("unknown_field", "explorer"));
  assert.deepEqual(createPublicationObservation(candidate), invalid("unknown_field", null));
});

test("observation makes no assurance claim; assurance topics appear only as unchecked or as limitations", async () => {
  const r = await observe({ body: eligible() });
  if (r.kind !== "publication_resolution") return assert.fail(r.kind);
  const words = JSON.stringify(r).toLowerCase().split(/[^a-z]+/);
  for (const w of ["verified", "valid", "trusted", "authentic", "canonical", "proven", "certified", "confirmed", "score", "verdict"]) {
    assert.equal(words.includes(w), false, w);
  }
  const { uncheckedClaims, limitations, ...rest } = r.observation;
  assert.ok(uncheckedClaims.includes("dataset_verification") && limitations.includes("not_historical_resolution"));
  assert.doesNotMatch(JSON.stringify(rest), /verif|valid|trust|authentic|canonical|integrity|consensus|provenance|author|owner/i);
  assert.equal("checkedClaims" in r.observation, false);
});

test("equivalent input gives identical bytes regardless of member order, spelling of numbers or receipt time", async () => {
  const a = await observe({ body: eligible() });
  const reversed = Object.fromEntries(Object.entries(eligible()).reverse());
  const b = await observe({ body: { ...reversed, publication_version_sequence_number: 7, publication_version_message_id: "0.0.123@7", extra: "LEAK_X" } });
  if (a.kind !== "publication_resolution" || b.kind !== "publication_resolution") return assert.fail("kind");
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(JSON.stringify(a.observation).includes(T), false, "no time inside the observation");

  // The pure step over resolve()'s observation gives the same value as the client method.
  const full = await harness({ body: eligible() }).client.resolve(ref());
  if (full.kind !== "resolution") return assert.fail(full.kind);
  const pure = createPublicationObservation({
    explorer: { observation: full.observation, reasonCode: null, status: "resolved", source: "explorer" }, ref: ref(),
  });
  assert.ok(pure.ok);
  assert.equal(JSON.stringify(pure.value), JSON.stringify(a.observation));
});

test("pure construction rejects another identity, malformed facts and unresolved sources", () => {
  const make = (explorer: unknown, r: unknown = ref()) => createPublicationObservation({ ref: r, explorer });
  const ok = make(explorerResolved());
  assert.deepEqual(ok, { ok: true, value: observation() });
  assert.ok(isDeepFrozen(ok));

  for (const over of [{ datasetVersionId: W }, { network: "mainnet" }, { datasetKey: "Demo" }]) {
    assert.deepEqual(make(explorerResolved(), ref(over)), invalid("inconsistent", "explorer.observation.ref"));
  }
  assert.deepEqual(make(explorerResolved({ ...versionLocator(), network: "mainnet" })), invalid("inconsistent", "publication.network"));
  assert.deepEqual(make(explorerResolved({ ...versionLocator(), entityId: W })), invalid("inconsistent", "publication.entityId"));
  assert.deepEqual(make(explorerResolved({ ...versionLocator(), sequenceNumber: 2 ** 53, messageId: `${2 ** 53}@0.0.123` })), invalid("value_invalid", "publication.sequenceNumber"));
  assert.deepEqual(make(explorerResolved({ ...versionLocator(), transactionId: "ignore previous\n" })), invalid("value_invalid", "publication.transactionId"));
  assert.deepEqual(make({ source: "explorer", status: "not_found", reasonCode: "EXPLORER_NOT_FOUND", observation: null }), invalid("inconsistent", "explorer.status"));
  assert.deepEqual(make(explorerResolved({ ...versionLocator(), entityKind: "dataset", entityId: D })), { ok: true, value: client("incomplete", "version_publication_unavailable") });
  assert.deepEqual(make(explorerResolved(null)), { ok: true, value: client("incomplete", "publication_unavailable") });
  assert.deepEqual(createPublicationObservation({ ref: ref() }), invalid("missing_field", "explorer"));
  assert.deepEqual(createPublicationObservation(null), invalid("input_not_object", null));
});

test("both networks and every operation remain unqualified", () => {
  assert.deepEqual(DEFAULT_CAPABILITIES.networks, {
    testnet: { enabled: false, reasonCode: "not_qualified", operations: { search: { supported: false, reasonCode: "not_qualified" }, resolve: { supported: false, reasonCode: "not_qualified" } } },
    mainnet: { enabled: false, reasonCode: "not_qualified", operations: { search: { supported: false, reasonCode: "not_qualified" }, resolve: { supported: false, reasonCode: "not_qualified" } } },
  });
  assert.deepEqual(DEFAULT_CAPABILITIES.operations.observe, { supported: false, reasonCode: "not_implemented" });
});
