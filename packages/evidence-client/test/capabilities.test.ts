import { test } from "node:test";
import assert from "node:assert/strict";
import {
  admitNetwork, admitOperation, clientOutcome, createExplorerDatasetClient, createCapabilities, DEFAULT_CAPABILITIES, reportUnavailable, staleReference,
} from "../src/index.ts";
import { isDeepFrozen } from "./fixtures.ts";

test("default capabilities: networks disabled, operations and reports unsupported, frozen", () => {
  const c = DEFAULT_CAPABILITIES;
  assert.deepEqual(c.networks, {
    testnet: { enabled: false, reasonCode: "not_qualified", operations: { search: { supported: false, reasonCode: "not_qualified" }, resolve: { supported: false, reasonCode: "not_qualified" } } },
    mainnet: { enabled: false, reasonCode: "not_qualified", operations: { search: { supported: false, reasonCode: "not_qualified" }, resolve: { supported: false, reasonCode: "not_qualified" } } },
  });
  assert.deepEqual(c.operations, {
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

test("operations are qualified one by one: neither the other operation nor the other network follows", () => {
  const reason = (caps: typeof DEFAULT_CAPABILITIES, n: unknown, op: unknown) => admitOperation(caps, n, op)?.reasonCode ?? null;
  const r = createCapabilities({ networks: { testnet: { search: true } } });
  assert.ok(r.ok);
  assert.deepEqual(r.value.networks, {
    testnet: { enabled: true, reasonCode: null, operations: { search: { supported: true, reasonCode: null }, resolve: { supported: false, reasonCode: "not_qualified" } } },
    mainnet: DEFAULT_CAPABILITIES.networks.mainnet,
  });
  assert.deepEqual(r.value.operations, DEFAULT_CAPABILITIES.operations);
  assert.deepEqual([reason(r.value, "testnet", "search"), reason(r.value, "testnet", "resolve")], [null, "operation_disabled"]);
  assert.deepEqual([reason(r.value, "mainnet", "search"), reason(r.value, "mainnet", "resolve")], ["network_disabled", "network_disabled"]);
  // Operations that do not exist, and names that only look like members, are never admitted.
  for (const op of ["observe", "report", "toString", "SEARCH", undefined, null, 1]) assert.equal(reason(r.value, "testnet", op), "operation_disabled");
  assert.equal(reason(r.value, "toString", "search"), "network_disabled");
  const both = createCapabilities({ networks: { mainnet: true, testnet: { search: false, resolve: false } } });
  assert.ok(both.ok);
  assert.deepEqual(both.value.networks.testnet, DEFAULT_CAPABILITIES.networks.testnet);
  assert.deepEqual([reason(both.value, "mainnet", "search"), reason(both.value, "mainnet", "resolve"), reason(both.value, "testnet", "search")], [null, null, "network_disabled"]);
  assert.ok(isDeepFrozen(r) && isDeepFrozen(both));
});

test("the client sends nothing for an operation that is not qualified on that network", async () => {
  const sent: string[] = [];
  const send = async (req: { operation: string; network: string }) => { sent.push(`${req.network} ${req.operation}`); return { kind: "failure", failure: "connection_failed" }; };
  const q = { type: "dataset", network: "testnet", q: "demo" };
  const ref = { type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: "1a111111-2222-4333-8444-55555555555f" };
  for (const [networks, search, resolve] of [
    [{ testnet: { search: true } }, null, "operation_disabled"], [{ testnet: { resolve: true } }, "operation_disabled", null],
    [{ mainnet: true }, "network_disabled", "network_disabled"], [{}, "network_disabled", "network_disabled"],
  ] as const) {
    const made = createExplorerDatasetClient({ transport: { send }, clock: { now: () => "2026-12-21T00:00:00.000Z" }, networks });
    assert.ok(made.ok);
    sent.length = 0;
    for (const [reason, op, call] of [
      [search, "search", () => made.value.search(q)], [resolve, "detail", () => made.value.resolve(ref)], [resolve, "detail", () => made.value.resolvePublication(ref)],
    ] as const) {
      const before = sent.length;
      const o = await call();
      if (reason === null) assert.deepEqual([o.kind, sent.slice(before)], ["transport", [`testnet ${op}`]]);
      else assert.deepEqual([o, sent.length], [clientOutcome("denied", reason), before]);
    }
  }
});

test("capability options are closed and not coerced; reports cannot be enabled", () => {
  const bad = (testnet: unknown, code: string, field: string) => assert.deepEqual(createCapabilities({ networks: { testnet } }), { ok: false, error: { code, field } });
  bad({ search: 1 }, "wrong_type", "networks.testnet.search");
  bad({ search: true, resolve: "true" }, "wrong_type", "networks.testnet.resolve");
  bad({ observe: true }, "unknown_field", "networks.testnet");
  bad({ get search() { return true; } }, "input_unreadable", "networks.testnet");
  bad(null, "wrong_type", "networks.testnet");
  bad([true, true], "input_not_object", "networks.testnet");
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
