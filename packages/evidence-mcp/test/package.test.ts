// Package contract: manifest, public entry inventory and import-time behavior. Offline.
// The source is imported dynamically only, so that the first import of it in this file happens under the traps.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

test("importing the entry touches no timer, network, clock, randomness or console", async () => {
  const touched: string[] = [];
  const targets: [object, string][] = [
    ...["fetch", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "WebSocket"].map((n): [object, string] => [globalThis, n]),
    [Date, "now"], [Math, "random"], [performance, "now"],
    ...["log", "info", "warn", "error", "debug"].map((n): [object, string] => [console, n]),
  ];
  const saved = targets.map(([o, name]) => Object.getOwnPropertyDescriptor(o, name));
  try {
    for (const [o, name] of targets) {
      Object.defineProperty(o, name, {
        configurable: true, writable: true, value: () => { touched.push(name); throw new Error(`ambient ${name}`); },
      });
    }
    await import("../src/index.ts");
  } finally {
    targets.forEach(([o, name], i) => {
      const d = saved[i];
      if (d === undefined) Reflect.deleteProperty(o, name);
      else Object.defineProperty(o, name, d);
    });
  }
  assert.deepEqual(touched, []);
});

test("the entry exports exactly the supported runtime names, unchanged from their modules", async () => {
  const entry = await import("../src/index.ts");
  assert.deepEqual(Object.keys(entry).sort(), [
    "LIMITS", "QUALIFIED", "SERVER_NAME", "TOOLS", "createCore", "createInFlight", "createInboundGuard", "encodeOutbound",
    "fitToolResponse", "rpcErrorMessage",
  ]);
  const tools = await import("../src/tools.ts");
  const frames = await import("../src/frames.ts");
  const schemas = await import("../src/schemas.ts");
  assert.equal(entry.createCore, tools.createCore);
  assert.equal(entry.TOOLS, tools.TOOLS);
  assert.equal(entry.QUALIFIED, tools.QUALIFIED);
  assert.equal(entry.fitToolResponse, frames.fitToolResponse);
  assert.equal(entry.LIMITS, schemas.LIMITS);
  // The simulated-qualification boundary exists for tests and is not reachable from the package.
  assert.equal(typeof tools.createGatedCore, "function");
  assert.equal("createGatedCore" in entry, false);
  assert.equal(JSON.stringify(entry.QUALIFIED), '{"testnet":{"search":false,"resolve":false},"mainnet":{"search":false,"resolve":false}}');
});

test("source imports only its own modules and names no ambient capability", () => {
  const dir = at("../src/");
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ["admission.ts", "frames.ts", "index.ts", "project.ts", "schemas.ts", "stdio.ts", "stdioReader.ts", "stdioWriter.ts", "tools.ts"]);
  const forbidden = [
    /from\s+["'](?!\.\/)/, /\bimport\s*\(/, /\bimport\s+["']/, /\brequire\s*\(/, /\bprocess\b/, /\bconsole\b/, /\bfetch\s*\(/,
    /\bsetTimeout\b/, /\bsetInterval\b/, /\bsetImmediate\b/, /\bDate\b/, /\bperformance\b/, /Math\.random/, /\bWebSocket\b/, /\beval\b/,
  ];
  for (const f of files) {
    const source = readFileSync(dir + f, "utf8").replace(/^\s*\/\/.*$/gm, "");
    for (const re of forbidden) assert.equal(re.test(source), false, `${f} matches ${String(re)}`);
  }
});

test("the manifest is private, ESM, dist-only, free of runtime dependencies and of lifecycle scripts", () => {
  const pkg = JSON.parse(readFileSync(at("../package.json"), "utf8")) as Record<string, unknown>;
  assert.equal(pkg.name, "@veraanchor/evidence-mcp");
  assert.equal(pkg.version, "0.0.0");
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.exports, { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } });
  assert.deepEqual(pkg.files, ["dist"]);
  assert.deepEqual(pkg.engines, { node: "^24.0.0" });
  for (const k of ["dependencies", "peerDependencies", "optionalDependencies", "bundleDependencies", "publishConfig", "bin", "main"]) {
    assert.equal(k in pkg, false, k);
  }
  // Exact set and commands: any other script, npm lifecycle and publication hooks included, fails here.
  assert.deepEqual(pkg.scripts, {
    test: "node --test test/*.test.ts",
    typecheck: "tsc -p tsconfig.json --noEmit && tsc -p tsconfig.test.json --noEmit",
    build: "tsc -p tsconfig.build.json",
  });
  const dev = pkg.devDependencies as Record<string, string>;
  assert.equal(dev.typescript, "5.9.3");
  for (const [name, version] of Object.entries(dev)) {
    assert.ok(["typescript", "@types/node"].includes(name), name);
    assert.match(version, /^[0-9]+\.[0-9]+\.[0-9]+$/, name);
  }
});
