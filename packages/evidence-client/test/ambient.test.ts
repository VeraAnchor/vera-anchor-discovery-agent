import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { snapshotInput, ref } from "./fixtures.ts";
import { eligible, jsonHeaders, page, T } from "./explorer-fixtures.ts";

// Static: package source contains no ambient I/O, clocks, randomness, storage or MCP/handle machinery.
test("source has no ambient I/O, clock, randomness, storage or dependency imports", () => {
  const dir = fileURLToPath(new URL("../src/", import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
  assert.deepEqual(files.sort(), [
    "capabilities.ts", "contracts.ts", "explorer.ts", "index.ts", "interfaces.ts", "internal.ts", "json.ts", "observation.ts",
    "outcomes.ts", "publication-observation.ts", "publication.ts", "transport.ts", "validate.ts",
  ]);
  const forbidden = [
    /\bfetch\s*\(/, /\bDate\b/, /\bperformance\b/, /Math\.random/, /\bcrypto\b/, /\bsetTimeout\b/, /\bsetInterval\b/,
    /\bprocess\b/, /\brequire\s*\(/, /\bimport\s*\(/, /from\s+["'](?!\.\/)/, /\blocalStorage\b/, /\bindexedDB\b/,
    /\bWebSocket\b/, /\bXMLHttpRequest\b/, /\bconsole\b/, /\beval\b/, /\bFunction\s*\(/, /\bttl\b/i, /\bhandle\b/i, /\bsession\b/i, /\bcache\b/i,
  ];
  for (const f of files) {
    const text = readFileSync(dir + f, "utf8").replace(/\/\/.*$/gm, "");
    for (const re of forbidden) assert.equal(re.test(text), false, `${f} matches ${re}`);
  }
});

test("package manifest is private, ESM, dependency-free, unpublishable", () => {
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  assert.equal(pkg.name, "@veraanchor/evidence-client");
  assert.equal(pkg.version, "0.0.0");
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, "module");
  for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "publishConfig", "bin", "files"]) {
    assert.equal(k in pkg, false, k);
  }
  // Exact set and commands: any other script, including npm lifecycle or publication hooks, fails here.
  assert.deepEqual(pkg.scripts, {
    test: "node --test test/*.test.ts",
    typecheck: "tsc -p tsconfig.json --noEmit",
    build: "tsc -p tsconfig.build.json",
  });
});

// Runtime: importing and exercising the public API touches no ambient capability.
test("runtime import and calls perform no ambient I/O", async () => {
  const g = globalThis as Record<string, unknown>;
  const names = ["fetch", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "WebSocket"];
  const saved = new Map(names.map((n) => [n, g[n]]));
  const savedRandom = Math.random;
  const savedNow = Date.now;
  const calls: string[] = [];
  const trap = (name: string) => () => { calls.push(name); throw new Error("ambient"); };
  try {
    for (const n of names) g[n] = trap(n);
    Math.random = trap("Math.random");
    Date.now = trap("Date.now");
    const api = await import(`../src/index.ts?ambient=${"1"}`);
    api.parseDatasetRef(ref());
    api.parseSearchInput({ type: "dataset", network: "testnet", q: "demo" });
    api.createPublicationObservationSnapshot(snapshotInput());
    api.createCapabilities({ networks: { testnet: true } });
    api.admitNetwork(api.DEFAULT_CAPABILITIES, "mainnet");
    api.reportUnavailable();
    api.staleReference();
    // Explorer client: all I/O and time through injected fakes only.
    const enc = new TextEncoder();
    const replies: Record<string, unknown> = { search: page(), detail: eligible() };
    const made = api.createExplorerDatasetClient({
      transport: { send: async (req: { operation: string; url: string; network: string }) => ({
        kind: "response", status: 200, headers: jsonHeaders(req.network), body: enc.encode(JSON.stringify(replies[req.operation])),
        finalUrl: req.url, redirected: false,
      }) },
      clock: { now: () => T },
      networks: { testnet: true },
    });
    assert.equal((await made.value.search({ type: "dataset", network: "testnet", q: "demo" })).kind, "search_results");
    assert.equal((await made.value.resolve(ref())).kind, "resolution");
    assert.equal((await made.value.resolve({ ...ref(), network: "mainnet" })).kind, "client");
  } finally {
    for (const [n, v] of saved) g[n] = v;
    Math.random = savedRandom;
    Date.now = savedNow;
  }
  assert.deepEqual(calls, []);
});
