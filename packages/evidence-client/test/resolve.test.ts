import { test } from "node:test";
import assert from "node:assert/strict";
import { assertNoLeak, current, eligible, harness, jsonHeaders, nullGroup, ref, T } from "./explorer-fixtures.ts";
import { D, isDeepFrozen, V, W } from "./fixtures.ts";

const gate = (status: string, reasonCode: string) => ({ kind: "source", source: "explorer", layer: "client_gate", status, reasonCode });
const denied = { kind: "client", status: "denied", reasonCode: "public_scope_denied", missing: [] };
const stale = { kind: "client", status: "stale_reference", reasonCode: "active_version_changed", missing: [] };

async function resolve(body: unknown, over: Record<string, unknown> = {}, headers?: [string, string][]) {
  const h = harness({ body, ...(headers ? { headers } : {}) });
  const r = await h.client.resolve(ref(over));
  assert.equal(h.calls.length, 1, "exactly one GET, no follow-on read");
  assertNoLeak(r);
  assert.ok(isDeepFrozen(r));
  return r;
}

test("eligible active detail resolves as an active-version snapshot with version publication", async () => {
  const r = await resolve(eligible());
  assert.deepEqual(r, {
    kind: "resolution", mode: "active_version_snapshot",
    observation: {
      ref: { type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V }, datasetId: D, version: 1,
      datasetFingerprint: "a".repeat(128), manifestHash: null,
      publication: {
        network: "testnet", entityKind: "dataset_version", entityId: V, topicId: "0.0.123", sequenceNumber: 7,
        messageId: "7@0.0.123", transactionId: null,
      },
    },
    publicationScope: "dataset_version", mirrorEligible: true, incomplete: null, gaps: ["mirror_not_observed"],
    explorerUrl: "https://veraanchor.com/datasets/demo?network=testnet",
    receipt: { source: "explorer", receivedAt: T }, check: "not_independently_checked",
    uncheckedClaims: ["dataset_contents", "plaintext", "ownership", "scientific_validity", "message_dataset_binding",
      "transaction_message_binding", "consensus_authenticity", "policy_approval", "dataset_verification"],
    limitations: ["explorer_claims_only", "active_version_snapshot", "not_historical_resolution", "origin_unauthenticated",
      "freshness_unknown", "no_mirror_observation", "no_policy_authority"],
  });
});

test("current detail without enabled state is unavailable; never inferred from a 200", async () => {
  assert.deepEqual(await resolve(current()), gate("unavailable", "enabled_state_unavailable"));
});

test("version movement, identity gaps and non-public scope", async () => {
  assert.deepEqual(await resolve({ ...eligible(), dataset_version_id: W }), stale);
  const noVersion = eligible();
  delete noVersion.dataset_version_id;
  assert.deepEqual(await resolve(noVersion), gate("unavailable", "identity_unavailable"));
  assert.deepEqual(await resolve({ ...eligible(), dataset_version_id: null }), gate("unavailable", "identity_unavailable"));
  assert.deepEqual(await resolve({ ...eligible(), dataset_version_id: ` ${V}` }), gate("unavailable", "identity_unavailable"));
  assert.deepEqual(await resolve({ ...eligible(), dataset_id: "x" }), gate("unavailable", "identity_unavailable"));
  assert.deepEqual(await resolve({ ...eligible(), version: 0 }), gate("unavailable", "identity_unavailable"));
  assert.deepEqual(await resolve({ ...eligible(), is_disabled: true }), denied);
  assert.deepEqual(await resolve({ ...eligible(), visibility: "private" }), denied);
  assert.deepEqual(await resolve({ ...eligible(), deleted_at: "2026-01-01T00:00:00Z" }), denied);
  assert.deepEqual(await resolve({ ...eligible(), deleted_at: null }), (await resolve(eligible())));
  assert.deepEqual(await resolve({ ...eligible(), is_disabled: 0 }), gate("unavailable", "response_invalid"));
  // Denial wins over version movement: no version facts about a non-public record.
  assert.deepEqual(await resolve({ ...eligible(), visibility: "private", dataset_version_id: W }), denied);
  assert.deepEqual(await resolve({ ...eligible(), publication_version_visibility: "private" }), denied);
  assert.deepEqual(await resolve({ ...eligible(), publication_dataset_visibility: "org" }), denied);
});

test("wrong key, wrong network and header checks", async () => {
  assert.deepEqual(await resolve({ ...eligible(), dataset_key: "Demo" }), gate("conflict", "dataset_key_mismatch"));
  assert.deepEqual(await resolve({ ...eligible(), hedera_network: "mainnet" }), gate("conflict", "response_network_mismatch"));
  // Shape is validated before contradiction: wrong key plus inconsistent message is unavailable.
  assert.deepEqual(await resolve({ ...eligible(), dataset_key: "Demo", publication_version_message_id: "8@0.0.123" }), gate("unavailable", "response_invalid"));
  assert.deepEqual(await resolve({ ...eligible(), hedera_network: "TESTNET" }), gate("unavailable", "response_invalid"));
  assert.deepEqual(await resolve({ ...eligible(), dataset_key: "../x" }), gate("unavailable", "response_invalid"));
  const ct: [string, string] = ["content-type", "application/json"];
  assert.deepEqual(await resolve(eligible(), {}, [ct]), gate("unavailable", "network_unconfirmed"));
  assert.deepEqual(await resolve(eligible(), {}, [ct, ["x-hedera-network", "testnet"], ["x-hedera-network", "testnet"]]), gate("unavailable", "network_unconfirmed"));
  assert.deepEqual(await resolve(eligible(), {}, [ct, ["x-hedera-network", "testnet,mainnet"]]), gate("unavailable", "network_unconfirmed"));
  assert.deepEqual(await resolve(eligible(), {}, [ct, ["x-hedera-network", "mainnet"]]), gate("conflict", "network_header_mismatch"));
});

test("mainnet and testnet resolution are isolated", async () => {
  const h = harness({ headers: jsonHeaders("mainnet"), body: { ...eligible("mainnet"), dataset_key: "A:b" } });
  const r = await h.client.resolve(ref({ network: "mainnet", datasetKey: "A:b" }));
  assert.equal(h.calls[0]?.request.url, "https://explorer.veraanchor.com/v1/datasets/A%3Ab?network=mainnet");
  if (r.kind !== "resolution") return assert.fail(r.kind);
  assert.equal(r.explorerUrl, "https://veraanchor.com/datasets/A%3Ab?network=mainnet");
  assert.equal(r.observation.publication?.network, "mainnet");
  // Same key served for testnet on a mainnet request never resolves; no switch or retry.
  const cross = harness({ headers: jsonHeaders("mainnet"), body: eligible("testnet") });
  assert.deepEqual(await cross.client.resolve(ref({ network: "mainnet" })), gate("conflict", "response_network_mismatch"));
  assert.equal(cross.calls.length, 1);
  const only = harness({ body: eligible() }, { mainnet: true });
  assert.deepEqual(await only.client.resolve(ref()), { kind: "client", status: "denied", reasonCode: "network_disabled", missing: [] });
  assert.equal(only.calls.length, 0);
});

test("Dataset fallback stays Dataset-scoped and cannot attest the version", async () => {
  const r = await resolve({ ...eligible(), ...nullGroup("version") });
  if (r.kind !== "resolution") return assert.fail(r.kind);
  assert.deepEqual(r.observation.publication, {
    network: "testnet", entityKind: "dataset", entityId: D, topicId: "0.0.124", sequenceNumber: 8, messageId: "8@0.0.124", transactionId: null,
  });
  assert.equal(r.publicationScope, "dataset");
  assert.equal(r.mirrorEligible, false);
  assert.deepEqual(r.incomplete, { kind: "client", status: "incomplete", reasonCode: "version_publication_unavailable", missing: [] });
  assert.deepEqual(r.gaps, ["version_publication_unavailable", "mirror_not_observed"]);
  // Null version visibility is allowed only with all version slots null.
  const nv = await resolve({ ...eligible(), ...nullGroup("version"), publication_version_visibility: null });
  assert.equal(nv.kind, "resolution");
  assert.deepEqual(await resolve({ ...eligible(), publication_version_visibility: null }), gate("unavailable", "response_invalid"));
});

test("missing or transaction-only locators remain incomplete", async () => {
  const none = await resolve({ ...eligible(), ...nullGroup("version"), ...nullGroup("dataset") });
  if (none.kind !== "resolution") return assert.fail(none.kind);
  assert.equal(none.observation.publication, null);
  assert.equal(none.publicationScope, null);
  assert.deepEqual(none.incomplete?.reasonCode, "publication_unavailable");
  assert.equal(none.mirrorEligible, false);

  const txOnly = await resolve({ ...eligible(), ...nullGroup("version"), publication_version_transaction_id: "0.0.9@1700000000.000000001" });
  if (txOnly.kind !== "resolution") return assert.fail(txOnly.kind);
  assert.deepEqual(txOnly.observation.publication, {
    network: "testnet", entityKind: "dataset_version", entityId: V, topicId: null, sequenceNumber: null, messageId: null,
    transactionId: "0.0.9@1700000000.000000001",
  });
  assert.deepEqual(txOnly.incomplete?.reasonCode, "message_locator_unavailable");
  assert.equal(txOnly.mirrorEligible, false);
});
