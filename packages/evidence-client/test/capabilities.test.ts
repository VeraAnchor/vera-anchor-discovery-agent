import { test } from "node:test";
import assert from "node:assert/strict";
import {
  admitNetwork, clientOutcome, createCapabilities, DEFAULT_CAPABILITIES, reportUnavailable, staleReference,
} from "../src/index.ts";
import { isDeepFrozen } from "./fixtures.ts";

test("default capabilities: networks disabled, operations and reports unsupported, frozen", () => {
  const c = DEFAULT_CAPABILITIES;
  assert.deepEqual(c.networks, {
    testnet: { enabled: false, reasonCode: "not_qualified" },
    mainnet: { enabled: false, reasonCode: "not_qualified" },
  });
  assert.deepEqual(c.operations, {
    search: { supported: false, reasonCode: "not_qualified" }, resolve: { supported: false, reasonCode: "not_qualified" },
    observe: { supported: false, reasonCode: "not_implemented" }, report: { supported: false, reasonCode: "not_implemented" },
  });
  assert.deepEqual(c.reports, { supported: false, reasonCode: "report_unavailable", missing: ["native_observation_report_profile"] });
  assert.equal(c.verifier, null);
  assert.deepEqual(c.types, ["dataset"]);
  assert.equal(c.client.version, "0.0.0");
  assert.deepEqual(c.limits, { searchLimitMin: 1, searchLimitMax: 20, searchLimitDefault: 10, queryMaxUnits: 128, datasetKeyMaxUnits: 256 });
  assert.ok(isDeepFrozen(c));
  assert.throws(() => { (c.networks.testnet as { enabled: boolean }).enabled = true; }, TypeError);
});

test("disabled networks deny; explicit enablement admits only that network", () => {
  assert.deepEqual(admitNetwork(DEFAULT_CAPABILITIES, "testnet"), { kind: "client", status: "denied", reasonCode: "network_disabled", missing: [] });
  assert.equal(admitNetwork(DEFAULT_CAPABILITIES, "mainnet")?.status, "denied");
  const r = createCapabilities({ networks: { testnet: true } });
  assert.ok(r.ok);
  assert.equal(admitNetwork(r.value, "testnet"), null);
  assert.equal(admitNetwork(r.value, "mainnet")?.reasonCode, "network_disabled");
  for (const n of [undefined, "TESTNET", "previewnet", 1, null]) assert.equal(admitNetwork(r.value, n)?.status, "denied");
  assert.deepEqual(r.value.reports, DEFAULT_CAPABILITIES.reports);
  assert.ok(isDeepFrozen(r));
});

test("capability options are closed and not coerced; reports cannot be enabled", () => {
  assert.ok(createCapabilities({}).ok);
  assert.deepEqual(createCapabilities({ networks: { testnet: "true" } }), { ok: false, error: { code: "wrong_type", field: "networks.testnet" } });
  assert.deepEqual(createCapabilities({ networks: { testnet: 1 } }), { ok: false, error: { code: "wrong_type", field: "networks.testnet" } });
  assert.deepEqual(createCapabilities({ reports: { supported: true } }), { ok: false, error: { code: "unknown_field", field: null } });
  assert.deepEqual(createCapabilities({ networks: { previewnet: true } }), { ok: false, error: { code: "unknown_field", field: "networks" } });
  assert.equal(createCapabilities(null).ok, false);
});

test("report requests are unsupported with explicit missing requirement", () => {
  const r = reportUnavailable();
  assert.deepEqual(r, { kind: "client", status: "unsupported", reasonCode: "report_unavailable", missing: ["native_observation_report_profile"] });
  assert.ok(isDeepFrozen(r));
});

test("client outcomes are closed per status", () => {
  assert.deepEqual(staleReference(), { kind: "client", status: "stale_reference", reasonCode: "active_version_changed", missing: [] });
  assert.equal(clientOutcome("incomplete", "message_locator_unavailable").status, "incomplete");
  assert.equal(clientOutcome("denied", "public_scope_denied").status, "denied");
  assert.equal(clientOutcome("unsupported", "mode_unsupported").reasonCode, "mode_unsupported");
  const bad = (f: () => unknown) => assert.throws(f, { name: "TypeError", message: /^evidence-client: invalid/ });
  bad(() => clientOutcome("denied", "report_unavailable" as never));
  bad(() => clientOutcome("verified" as never, "network_disabled" as never));
  bad(() => clientOutcome("toString" as never, "network_disabled" as never));
  bad(() => clientOutcome("denied", "network_disabled", ["native_observation_report_profile"]));
  bad(() => clientOutcome("unsupported", "report_unavailable", ["anything" as never]));
  bad(() => clientOutcome("unsupported", "report_unavailable", ["qualified_network", "qualified_network"]));
  assert.ok(isDeepFrozen(staleReference()));
});
