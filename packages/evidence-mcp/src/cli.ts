#!/usr/bin/env node
// The vera-evidence-mcp executable. It takes no arguments and serves MCP on stdin and stdout. This is the only module
// that touches the process, its streams, the clock, a timer or Node's network modules, and nothing in the package entry
// imports it. What the network modules are asked to do is decided in transportNode.ts.
import type { Agent as HttpsAgent } from "node:https";
import { createLifecycle, startupRefusal } from "./lifecycle.ts";

const life = createLifecycle({
  on: (event, listener) => { process.on(event, listener); },
  writeDiagnostic: (line) => {
    try {
      // A reader of stderr that has gone is no reason to stop serving.
      if (process.stderr.listenerCount("error") === 0) process.stderr.on("error", () => {});
      process.stderr.write(`${line}\n`);
    } catch { /* no usable stderr: nothing can be reported */ }
  },
  setExitCode: (code) => { process.exitCode = code; },
  exit: (code) => { process.exit(code); },
  releaseInput: () => { process.stdin.destroy(); },
  setGraceTimer: (fn, ms) => { setTimeout(fn, ms).unref(); },
});
life.install();

const refusal = startupRefusal(process.argv.length - 2, process.versions.node, (name) => name in process.env);
if (refusal !== null) {
  life.refuse(refusal);
} else {
  try {
    // Loaded here, not above: a dependency that is missing or fails to load then ends in a fixed code, not in Node's
    // report with its paths, and the checks above come first. That holds for Node's own network modules too: loading
    // them reads the file NODE_EXTRA_CA_CERTS names, and prints its path when it cannot.
    const { start } = await import("./serve.ts");
    const { Resolver } = await import("node:dns/promises");
    const { Agent, request } = await import("node:https");
    const { rootCertificates } = await import("node:tls");
    if (!life.ending()) {
      start({
        stdin: process.stdin,
        stdout: process.stdout,
        scheduler: {
          now: () => performance.now(),
          set: (fn, ms) => setTimeout(fn, ms),
          clear: (timer) => { clearTimeout(timer as NodeJS.Timeout); },
        },
        net: {
          resolver: () => new Resolver(),
          agent: (options) => new Agent(options),
          request: (options, onResponse) => request({ ...options, agent: options.agent as HttpsAgent }, onResponse),
          rootCertificates: () => rootCertificates,
        },
        utcNow: () => new Date().toISOString(),
        randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      }, life);
    }
  } catch {
    life.refuse("startup_failed");
  }
}
