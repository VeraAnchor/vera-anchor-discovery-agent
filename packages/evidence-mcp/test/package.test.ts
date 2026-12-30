// Package contract: manifest, public entry inventory and import-time behavior. Offline.
// The source is imported dynamically only, so that the first import of it in this file happens under the traps.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  assert.equal(JSON.stringify(entry.QUALIFIED), '{"testnet":{"search":true,"resolve":true},"mainnet":{"search":true,"resolve":true}}');
  // Publication observation is qualified on both networks for the server. Neither its flags, the handle contract's tool
  // list nor the handle store can be reached from the package.
  assert.equal(JSON.stringify(tools.OBSERVATION), '{"testnet":true,"mainnet":true}');
  assert.equal(Object.isFrozen(tools.OBSERVATION), true);
  for (const name of ["OBSERVATION", "OBSERVATION_TOOLS", "createHandleStore"]) assert.equal(name in entry, false, name);
  // The executable's secure random source for handles is the platform's, named once.
  assert.equal(readFileSync(at("../src/cli.ts"), "utf8").split("crypto.getRandomValues(new Uint8Array(n))").length - 1, 1);
  assert.equal(readFileSync(at("../package.json"), "utf8").includes(`"@veraanchor/verifier": "${schemas.VERIFIER.version}"`), true);
});

test("source imports only its own modules and names no ambient capability", () => {
  const dir = at("../src/");
  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ["address.ts", "admission.ts", "cli.ts", "frames.ts", "handles.ts", "index.ts", "lifecycle.ts", "mirrorObserver.ts", "mirrorTransport.ts", "project.ts", "schemas.ts", "sdkServer.ts", "serve.ts", "stdio.ts", "stdioReader.ts", "stdioWriter.ts", "tools.ts", "transportNode.ts"]);
  const forbidden = [
    /from\s+["'](?!\.\/)/, /\bimport\s*\(/, /\bimport\s+["']/, /\brequire\s*\(/, /\bprocess\b/, /\bconsole\b/, /\bfetch\s*\(/,
    /\bsetTimeout\b/, /\bsetInterval\b/, /\bsetImmediate\b/, /\bDate\b/, /\bperformance\b/, /Math\.random/, /\bWebSocket\b/, /\beval\b/,
  ];
  // The exceptions, each counted and set aside in its one file; every other rule still applies there.
  // - The SDK adapter imports the pinned SDK's main entry, once for values and once for types.
  // - The executable's composition imports the SDK's stdio entry and the Evidence Client, once each.
  // - The Explorer transport imports the Evidence Client's request rules, once for values and once for types.
  // - The Mirror transport and observer import the Evidence Client likewise. The observer alone imports the published
  //   verifier, its Dataset entry only.
  // - The executable alone uses the process, timers and clocks, and loads the composition and Node's DNS, HTTPS and TLS
  //   modules by one dynamic import each, after its start-up checks.
  const SDK_IMPORT = 'from "@modelcontextprotocol/server";';
  const SERVE_IMPORTS: [string, Record<string, number>][] = [
    ['from "@modelcontextprotocol/server/stdio";', { "serve.ts": 1 }],
    ['from "@veraanchor/evidence-client";', { "serve.ts": 1, "transportNode.ts": 2, "mirrorTransport.ts": 2, "mirrorObserver.ts": 2 }],
    ['from "@veraanchor/verifier/dataset";', { "mirrorObserver.ts": 2 }],
  ];
  const CLI_TYPES = 'import type { Agent as HttpsAgent } from "node:https";';
  const CLI_LOADS = ['await import("./serve.ts")', 'await import("node:dns/promises")', 'await import("node:https")', 'await import("node:tls")'];
  const cliMay = [/\bprocess\b/, /\bsetTimeout\b/, /\bDate\b/, /\bperformance\b/].map(String);
  for (const f of files) {
    let source = readFileSync(dir + f, "utf8").replace(/^\s*\/\/.*$/gm, "");
    const sdkImports = source.split(SDK_IMPORT).length - 1;
    assert.equal(sdkImports, f === "sdkServer.ts" ? 2 : 0, `${f} SDK imports`);
    if (f === "sdkServer.ts") source = source.replaceAll(SDK_IMPORT, 'from "./sdk";');
    for (const [spec, allowed] of SERVE_IMPORTS) {
      assert.equal(source.split(spec).length - 1, allowed[f] ?? 0, `${f} ${spec}`);
      if (f in allowed) source = source.replaceAll(spec, 'from "./package";');
    }
    for (const load of [CLI_TYPES, ...CLI_LOADS]) {
      assert.equal(source.split(load).length - 1, f === "cli.ts" ? 1 : 0, `${f} ${load}`);
      if (f === "cli.ts" && load !== CLI_TYPES) assert.ok(source.indexOf(load) > source.indexOf("life.refuse(refusal)"), "loaded before the checks");
    }
    if (f === "cli.ts") for (const load of [CLI_TYPES, ...CLI_LOADS]) source = source.replace(load, "");
    assert.equal(source.includes("@modelcontextprotocol"), false, f);
    assert.equal(source.includes("node:"), false, f);
    for (const re of f === "cli.ts" ? forbidden.filter((x) => !cliMay.includes(String(x))) : forbidden) assert.equal(re.test(source), false, `${f} matches ${String(re)}`);
  }
});

test("the entry's import graph is its own seven modules: no SDK, adapter, transport or executable is loaded through it", () => {
  // Static closure over relative imports. The test above shows that no source file but cli.ts has a dynamic import.
  const dir = at("../src/");
  const closure = (entry: string): string[] => {
    const seen = new Set<string>();
    const visit = (f: string): void => {
      if (seen.has(f)) return;
      seen.add(f);
      for (const m of readFileSync(dir + f, "utf8").matchAll(/from\s+["']\.\/([A-Za-z]+\.ts)["']/g)) visit(m[1] as string);
    };
    visit(entry);
    return [...seen].sort();
  };
  assert.deepEqual(closure("index.ts"), ["admission.ts", "frames.ts", "handles.ts", "index.ts", "project.ts", "schemas.ts", "tools.ts"]);
  // The handle store is host-neutral: it reaches the schema constants and nothing else.
  assert.deepEqual(closure("handles.ts"), ["handles.ts", "schemas.ts"]);
  assert.equal(closure("sdkServer.ts").includes("index.ts"), false);
  // Nothing imports the executable, and what it loads before its start-up checks is free of packages.
  for (const f of readdirSync(dir)) assert.equal(f !== "cli.ts" && closure(f).includes("cli.ts"), false, f);
  for (const f of ["sdkServer.ts", "serve.ts", "transportNode.ts"]) assert.equal(closure("cli.ts").includes(f), false, f);
  assert.equal(closure("serve.ts").includes("transportNode.ts"), true);
  // The Mirror observer is wired in one place, the executable's composition: no other module reaches it or its transport.
  const mirror = ["mirrorObserver.ts", "mirrorTransport.ts"];
  for (const f of readdirSync(dir)) if (!mirror.includes(f)) assert.deepEqual(closure(f).filter((x) => mirror.includes(x)), f === "serve.ts" ? mirror : [], f);
  assert.deepEqual(closure("mirrorObserver.ts").filter((x) => mirror.includes(x)), mirror);

  // At run time, in a fresh child with an empty environment: every module resolved while the entry loads. The same
  // probe on the adapter is the positive control.
  const probe = [
    'import { registerHooks } from "node:module";',
    "const seen = [];",
    "registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); seen.push(r.url); return r; } });",
    "const before = Object.getOwnPropertyNames(globalThis).length;",
    "await import(process.argv[1]);",
    "process.stdout.write(JSON.stringify({ seen, added: Object.getOwnPropertyNames(globalThis).length - before }));",
  ].join("\n");
  const load = (file: string): { seen: string[]; added: number } => {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", probe, at(`../src/${file}`)], { env: {}, shell: false, encoding: "utf8", timeout: 30000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    return JSON.parse(r.stdout) as { seen: string[]; added: number };
  };
  const entry = load("index.ts");
  assert.deepEqual([...new Set(entry.seen.map((u) => u.slice(u.lastIndexOf("/") + 1)))].sort(), ["admission.ts", "frames.ts", "handles.ts", "index.ts", "project.ts", "schemas.ts", "tools.ts"]);
  assert.equal(entry.seen.some((u) => u.includes("node_modules") || u.startsWith("node:")), false);
  assert.equal(entry.added, 0);
  const adapter = load("sdkServer.ts");
  assert.equal(adapter.seen.some((u) => u.includes("/node_modules/@modelcontextprotocol/server/")), true);
});

test("the live check is not a test file, is not packed and refuses to run without its exact arguments", () => {
  // `npm test` runs test/*.test.ts, and only dist/ is packed.
  assert.deepEqual(readdirSync(at("./live/")).sort(), ["explorer-child.ts", "explorer.ts"]);
  for (const args of [[], ["testnet"], ["testnet", "search"], ["previewnet", "search", "demo"], ["testnet", "verify", "demo"], ["testnet", "resolve", "demo"], ["testnet", "search", "demo", "x"]]) {
    const r = spawnSync(process.execPath, [at("./live/explorer.ts"), ...args], { env: {}, shell: false, encoding: "utf8", timeout: 30000 });
    assert.deepEqual([r.status, r.stdout], [2, ""], args.join(" "));
    assert.match(r.stderr, /^usage: /);
  }
});

test("the manifest is public, MIT, ESM, an explicit file list, with one bin, three exactly pinned dependencies and no lifecycle scripts", () => {
  const pkg = JSON.parse(readFileSync(at("../package.json"), "utf8")) as Record<string, unknown>;
  assert.equal(pkg.name, "@veraanchor/evidence-mcp");
  assert.equal(pkg.version, "0.1.1");
  assert.equal(pkg.mcpName, "io.github.VeraAnchor/evidence-mcp");
  assert.deepEqual(pkg.repository, { type: "git", url: "git+https://github.com/VeraAnchor/vera-anchor-discovery-agent.git", directory: "packages/evidence-mcp" });
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.exports, { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } });
  assert.deepEqual(pkg.files, ["dist", "LICENSE", "README.md", "npm-shrinkwrap.json"]);
  assert.deepEqual(pkg.engines, { node: "^24.0.0" });
  assert.deepEqual(pkg.publishConfig, { access: "public" });
  // Exactly the MCP SDK server package and the published verifier at their qualified versions, and this repository's
  // Evidence Client: no range, no fourth runtime package.
  assert.deepEqual(pkg.dependencies, { "@modelcontextprotocol/server": "2.6.0", "@veraanchor/evidence-client": "0.1.0", "@veraanchor/verifier": "0.5.1" });
  const client = JSON.parse(readFileSync(at("../../evidence-client/package.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual([client.name, client.version, client.dependencies], ["@veraanchor/evidence-client", "0.1.0", undefined]);
  // One executable, which is not an export: it can be run but not imported by path.
  assert.deepEqual(pkg.bin, { "vera-evidence-mcp": "dist/cli.js" });
  assert.equal(readFileSync(at("../src/cli.ts"), "utf8").startsWith("#!/usr/bin/env node\n"), true);
  for (const k of ["private", "peerDependencies", "optionalDependencies", "bundleDependencies", "main"]) {
    assert.equal(k in pkg, false, k);
  }
  // The published shrinkwrap holds the manifest's own pins and the qualified runtime graph, by registry integrity: seven
  // packages, every one from the public npm registry, none for development and none with an install script.
  const wrap = JSON.parse(readFileSync(at("../npm-shrinkwrap.json"), "utf8")) as { name: string; version: string; lockfileVersion: number; packages: Record<string, Record<string, unknown>> };
  assert.deepEqual([wrap.name, wrap.version, wrap.lockfileVersion], [pkg.name, pkg.version, 3]);
  assert.deepEqual(wrap.packages[""]?.dependencies, pkg.dependencies);
  const locked = Object.entries(wrap.packages).filter(([path]) => path !== "");
  assert.deepEqual(locked.map(([path, r]) => `${path.slice(path.lastIndexOf("node_modules/") + 13)}@${String(r.version)}`).sort(), [
    "@modelcontextprotocol/core@2.6.0", "@modelcontextprotocol/server@2.6.0", "@noble/hashes@2.5.0", "@opentelemetry/api@1.9.1",
    "@veraanchor/evidence-client@0.1.0", "@veraanchor/verifier@0.5.1", "zod@4.6.7",
  ]);
  for (const [path, r] of locked) {
    assert.match(String(r.resolved), /^https:\/\/registry\.npmjs\.org\/[@a-z/-]+\/-\/[a-z-]+-[0-9.]+\.tgz$/, path);
    assert.match(String(r.integrity), /^sha512-[A-Za-z0-9+/]{86}==$/, path);
    for (const k of ["dev", "optional", "peer", "hasInstallScript", "link"]) assert.equal(k in r, false, `${path} ${k}`);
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

test("the MCP Registry manifest names this package, version and repository, over stdio, and is not packed", () => {
  const pkg = JSON.parse(readFileSync(at("../package.json"), "utf8")) as { name: string; version: string; mcpName: string; files: string[]; repository: { url: string; directory: string } };
  const server = JSON.parse(readFileSync(at("../server.json"), "utf8")) as Record<string, unknown>;
  const { description, ...rest } = server;
  // The whole manifest but its description: no remote, argument, environment variable, header or secret can be added unseen.
  assert.deepEqual(rest, {
    $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
    name: pkg.mcpName,
    repository: { url: pkg.repository.url.replace(/^git\+/, "").replace(/\.git$/, ""), source: "github", subfolder: pkg.repository.directory },
    version: pkg.version,
    packages: [{ registryType: "npm", registryBaseUrl: "https://registry.npmjs.org", identifier: pkg.name, version: pkg.version, transport: { type: "stdio" } }],
  });
  // The registry refuses a description over 100 characters.
  assert.ok(typeof description === "string" && description.length >= 1 && description.length <= 100, String(description));
  assert.equal(pkg.files.includes("server.json"), false);
});
