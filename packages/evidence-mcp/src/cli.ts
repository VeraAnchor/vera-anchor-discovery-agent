#!/usr/bin/env node
// The vera-evidence-mcp executable. It takes no arguments and serves MCP on stdin and stdout. This is the only module
// that touches the process, its streams, the clock or a timer, and nothing in the package entry imports it.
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
    // report with its paths, and the checks above come first.
    const { start } = await import("./serve.ts");
    if (!life.ending()) {
      start({
        stdin: process.stdin,
        stdout: process.stdout,
        scheduler: {
          now: () => performance.now(),
          set: (fn, ms) => setTimeout(fn, ms),
          clear: (timer) => { clearTimeout(timer as NodeJS.Timeout); },
        },
        utcNow: () => new Date().toISOString(),
      }, life);
    }
  } catch {
    life.refuse("startup_failed");
  }
}
