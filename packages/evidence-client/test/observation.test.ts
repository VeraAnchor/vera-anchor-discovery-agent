import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicationObservationSnapshot, LIMITATIONS, normalizeTransactionId, UNCHECKED_CLAIMS } from "../src/index.ts";
import { D, explorerResolved, isDeepFrozen, mirrorResolved, ref, skip, snapshotInput, versionLocator, W } from "./fixtures.ts";

const build = (input: unknown) => createPublicationObservationSnapshot(input);
const err = (input: unknown) => {
  const r = build(input);
  assert.equal(r.ok, false);
  return r.ok ? null : r.error;
};

test("both sources resolved: separate facts, derived claims, fixed limitations, no aggregate", () => {
  const r = build(snapshotInput());
  assert.ok(r.ok);
  const s = r.value;
  assert.equal(s.mode, "publication_observation");
  assert.deepEqual(s.checkedClaims, [
    "explorer_key_network", "explorer_active_version", "explorer_publication_reference",
    "mirror_message_locator", "mirror_message_digest_length_timestamp",
  ]);
  assert.deepEqual(s.uncheckedClaims, [...UNCHECKED_CLAIMS]);
  assert.deepEqual(s.limitations, [...LIMITATIONS]);
  assert.deepEqual(Object.keys(s).sort(), ["checkedClaims", "explorer", "limitations", "mirror", "mode", "ref", "uncheckedClaims"]);
  assert.ok(isDeepFrozen(r));
  assert.throws(() => { (s.checkedClaims as string[]).push("dataset_verification"); }, TypeError);
});

test("snapshot is isolated from later input mutation", () => {
  const input = snapshotInput();
  const r = build(input);
  assert.ok(r.ok);
  input.explorer.observation.version = 99;
  input.mirror.observation.messageBytes = 99;
  assert.equal(r.value.explorer.status === "resolved" && r.value.explorer.observation.version, 1);
  assert.equal(r.value.mirror.status === "resolved" && r.value.mirror.observation.messageBytes, 3);
});

test("transaction observation must match the normalized Explorer reference", () => {
  const loc = { ...versionLocator(), transactionId: "0.0.9-1700000000-1" };
  const tx = { transactionId: "0.0.9@1700000000.000000001", consensusTimestamp: null };
  const r = build({ ref: ref(), explorer: explorerResolved(loc), mirror: mirrorResolved(tx) });
  assert.ok(r.ok);
  assert.equal(r.value.checkedClaims.at(-1), "mirror_transaction_success");
  assert.equal(err({ ref: ref(), explorer: explorerResolved(loc), mirror: mirrorResolved({ ...tx, transactionId: "0.0.9@1700000000.000000002" }) })?.code, "inconsistent");
  assert.equal(err({ ref: ref(), explorer: explorerResolved(loc), mirror: mirrorResolved(null) })?.code, "inconsistent");
  assert.equal(err({ ref: ref(), explorer: explorerResolved(), mirror: mirrorResolved(tx) })?.code, "inconsistent");
  assert.equal(normalizeTransactionId("0.0.9@1700000000.5"), "0.0.9@1700000000.000000005");
  assert.equal(normalizeTransactionId("0.0.9@1700000000"), null);
});

test("Mirror skip is required and exact for each ineligible Explorer state", () => {
  const notFound = { source: "explorer", status: "not_found", reasonCode: "EXPLORER_NOT_FOUND", observation: null };
  const cases: Array<[unknown, string]> = [
    [notFound, "EXPLORER_NOT_RESOLVED"],
    [explorerResolved(null), "PUBLICATION_UNAVAILABLE"],
    [explorerResolved({ ...versionLocator(), entityKind: "dataset", entityId: D, topicId: "0.0.124", sequenceNumber: 8, messageId: "8@0.0.124" }), "DATASET_ONLY_PUBLICATION"],
    [explorerResolved({ ...versionLocator(), topicId: null, sequenceNumber: null, messageId: null, transactionId: "0.0.9@1700000000.000000001" }), "MESSAGE_LOCATOR_UNAVAILABLE"],
  ];
  for (const [explorer, code] of cases) {
    const r = build({ ref: ref(), explorer, mirror: skip(code) });
    assert.ok(r.ok, code);
    assert.equal(r.value.mirror.status, "not_attempted");
    assert.equal(err({ ref: ref(), explorer, mirror: mirrorResolved() })?.code, "inconsistent");
    assert.equal(err({ ref: ref(), explorer, mirror: skip("PUBLICATION_UNAVAILABLE" === code ? "EXPLORER_NOT_RESOLVED" : "PUBLICATION_UNAVAILABLE") })?.code, "inconsistent");
  }
  assert.equal(err({ ...snapshotInput(), mirror: skip("EXPLORER_NOT_RESOLVED") })?.code, "inconsistent");
  const nf = build({ ref: ref(), explorer: notFound, mirror: skip("EXPLORER_NOT_RESOLVED") });
  assert.ok(nf.ok);
  assert.deepEqual(nf.value.checkedClaims, []);
});

test("source-specific negative outcomes use closed reason tables", () => {
  const ex = (status: string, reasonCode: unknown) => ({ ref: ref(), explorer: { source: "explorer", status, reasonCode, observation: null }, mirror: skip("EXPLORER_NOT_RESOLVED") });
  assert.ok(build(ex("conflict", "PUBLIC_DATASET_KEY_MISMATCH")).ok);
  assert.ok(build(ex("unavailable", "PUBLIC_DATASET_RESPONSE_INVALID")).ok);
  assert.ok(build(ex("invalid", "EXPLORER_LEGACY_INVALID")).ok);
  assert.equal(err(ex("conflict", "EXPLORER_NOT_FOUND"))?.field, "explorer.reasonCode");
  assert.equal(err(ex("not_found", null))?.field, "explorer.reasonCode");
  assert.equal(err(ex("invalid", "MIRROR_RESPONSE_INVALID"))?.field, "explorer.reasonCode");
  assert.equal(err(ex("invalid", "explorer_bad"))?.field, "explorer.reasonCode");
  assert.equal(err(ex("consistent", null))?.field, "explorer.status");
  assert.equal(err(ex("toString", "EXPLORER_NOT_FOUND"))?.field, "explorer.status");

  const mi = (status: string, reasonCode: unknown) => ({ ...snapshotInput(), mirror: { source: "mirror", status, reasonCode, observation: null } });
  assert.ok(build(mi("conflict", "MIRROR_MESSAGE_SCOPE_MISMATCH")).ok);
  assert.ok(build(mi("unavailable", "MIRROR_MESSAGE_NOT_FOUND")).ok);
  assert.ok(build(mi("invalid", "MIRROR_LEGACY_INVALID")).ok);
  assert.equal(err(mi("not_found", "MIRROR_MESSAGE_NOT_FOUND"))?.field, "mirror.status");
  assert.equal(err(mi("conflict", "MIRROR_RESPONSE_INVALID"))?.field, "mirror.reasonCode");
  assert.equal(err(mi("unavailable", "EXPLORER_HTTP_UNAVAILABLE"))?.field, "mirror.reasonCode");
  const neg = build(mi("conflict", "MIRROR_MESSAGE_SCOPE_MISMATCH"));
  assert.ok(neg.ok);
  assert.deepEqual(neg.value.checkedClaims, ["explorer_key_network", "explorer_active_version", "explorer_publication_reference"]);
});

test("impossible states fail closed", () => {
  const resolvedWithReason = { ...explorerResolved(), reasonCode: "EXPLORER_NOT_FOUND" };
  assert.equal(err({ ...snapshotInput(), explorer: resolvedWithReason })?.code, "inconsistent");
  const negativeWithFacts = { ...explorerResolved(), status: "conflict", reasonCode: "PUBLIC_NETWORK_MISMATCH" };
  assert.equal(err({ ref: ref(), explorer: negativeWithFacts, mirror: skip("EXPLORER_NOT_RESOLVED") })?.code, "inconsistent");
  assert.equal(err({ ...snapshotInput(), explorer: { ...explorerResolved(), source: "mirror" } })?.field, "explorer.source");
  const m = mirrorResolved();
  assert.equal(err({ ...snapshotInput(), mirror: { ...m, observation: { ...m.observation, sequenceNumber: 8 } } })?.code, "inconsistent");
  assert.equal(err({ ...snapshotInput(), mirror: { ...m, observation: { ...m.observation, network: "mainnet" } } })?.code, "inconsistent");
  assert.equal(err({ ...snapshotInput(), mirror: { ...m, observation: { ...m.observation, topicId: "0.0.124" } } })?.code, "inconsistent");
});

test("Explorer observation must bind the requested ref exactly", () => {
  const e = explorerResolved();
  const swap = (patch: Record<string, unknown>) => ({ ...snapshotInput(), explorer: { ...e, observation: { ...e.observation, ref: { ...ref(), ...patch } } } });
  assert.equal(err(swap({ datasetVersionId: W }))?.code, "inconsistent");
  assert.equal(err(swap({ datasetKey: "Demo" }))?.code, "inconsistent");
  assert.equal(err(swap({ network: "mainnet" }))?.code, "inconsistent");
  const otherVersionLoc = explorerResolved({ ...versionLocator(), entityId: W });
  assert.equal(err({ ...snapshotInput(), explorer: otherVersionLoc })?.field, "publication.entityId");
  const mainnetLoc = explorerResolved({ ...versionLocator(), network: "mainnet" });
  assert.equal(err({ ...snapshotInput(), explorer: mainnetLoc })?.field, "publication.network");
});

test("locator and fact grammar", () => {
  const loc = (patch: Record<string, unknown>) => ({ ...snapshotInput(), explorer: explorerResolved({ ...versionLocator(), ...patch }) });
  assert.equal(err(loc({ messageId: "0.0.123@7" }))?.code, "inconsistent");
  assert.equal(err(loc({ topicId: "0.0.0", messageId: "7@0.0.0" }))?.field, "publication.topicId");
  assert.equal(err(loc({ sequenceNumber: "7" }))?.field, "publication.sequenceNumber");
  assert.equal(err(loc({ sequenceNumber: 2 ** 53 }))?.field, "publication.sequenceNumber");
  assert.equal(err(loc({ topicId: null, sequenceNumber: null, messageId: null }))?.code, "inconsistent");
  assert.equal(err(loc({ topicId: null }))?.field, "publication.topicId");
  assert.equal(err(loc({ entityKind: "sage_job" }))?.field, "publication.entityKind");
  const e = explorerResolved();
  const obs = (patch: Record<string, unknown>) => ({ ...snapshotInput(), explorer: { ...e, observation: { ...e.observation, ...patch } } });
  assert.equal(err(obs({ datasetFingerprint: "A".repeat(128) }))?.field, "explorer.observation.datasetFingerprint");
  assert.equal(err(obs({ version: 0 }))?.field, "explorer.observation.version");
  assert.equal(err(obs({ version: 2 ** 31 }))?.field, "explorer.observation.version");
  assert.equal(err(obs({ ownerUserId: "LEAK_OWNER" }))?.code, "unknown_field");
  const m = mirrorResolved();
  const mo = (patch: Record<string, unknown>) => ({ ...snapshotInput(), mirror: { ...m, observation: { ...m.observation, ...patch } } });
  assert.equal(err(mo({ messageBytes: 0 }))?.field, "mirror.observation.messageBytes");
  assert.equal(err(mo({ messageBytes: 1_048_577 }))?.field, "mirror.observation.messageBytes");
  assert.equal(err(mo({ consensusTimestamp: "1700000000" }))?.field, "mirror.observation.consensusTimestamp");
  assert.equal(err(mo({ rawMessage: "YWJj" }))?.code, "unknown_field");
});

test("unknown fields at every level are rejected without echo", () => {
  const e = err({ ...snapshotInput(), aggregate: "consistent" });
  assert.deepEqual(e, { code: "unknown_field", field: null });
  assert.equal(err({ ...snapshotInput(), checkedClaims: ["dataset_verification"] })?.code, "unknown_field");
  assert.equal(err({ ...snapshotInput(), mirror: { ...mirrorResolved(), verified: true } })?.code, "unknown_field");
});
