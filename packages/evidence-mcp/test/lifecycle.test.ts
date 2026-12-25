// The process lifecycle over a recorded host: which event decides the end, exit codes, the grace, repeated signals, and
// what may reach stderr. No process, stream or timer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLifecycle, REFUSED_ENVIRONMENT, SHUTDOWN_SIGNALS, startupRefusal } from "../src/lifecycle.ts";
import type { DiagnosticCode } from "../src/lifecycle.ts";
import { LIMITS } from "../src/schemas.ts";
import type { StdioCloseReason, StdioDiagnostic } from "../src/stdio.ts";

function rig(close?: () => Promise<void>) {
  const log: string[] = [];
  const listeners = new Map<string, () => void>();
  let grace: (() => void) | undefined;
  const life = createLifecycle({
    on: (event, listener) => { assert.equal(listeners.has(event), false, event); listeners.set(event, listener); },
    writeDiagnostic: (line) => { log.push(`stderr ${line}`); },
    setExitCode: (code) => { log.push(`code ${String(code)}`); },
    exit: (code) => { log.push(`exit ${String(code)}`); },
    releaseInput: () => { log.push("release"); },
    setGraceTimer: (fn, ms) => { log.push(`grace ${String(ms)}`); grace = fn; },
  });
  life.install();
  const serving = (): void => { life.attach(close ?? (() => { log.push("close"); return Promise.resolve(); })); };
  return { life, log, listeners, serving, fire: (event: string) => { listeners.get(event)?.(); }, overrun: () => { grace?.(); } };
}

test("the listeners are exactly the three signals and the two fault events", () => {
  const r = rig();
  assert.deepEqual([...r.listeners.keys()], ["SIGINT", "SIGTERM", "SIGHUP", "uncaughtException", "unhandledRejection"]);
  assert.deepEqual(r.log, []);
  assert.equal(r.life.ending(), false);
});

for (const signal of SHUTDOWN_SIGNALS) {
  test(`${signal} while serving: code 0, one grace, one close, then input is released when the transport ends`, () => {
    const r = rig();
    r.serving();
    r.fire(signal);
    assert.equal(r.life.ending(), true);
    r.life.ended("closed");
    assert.deepEqual(r.log, ["code 0", `grace ${String(LIMITS.shutdownGraceMs)}`, "close", "release"]);
  });
}

test("repeated and mixed signals, before and after the transport ended, change nothing", () => {
  const r = rig();
  r.serving();
  r.fire("SIGINT");
  for (const s of [...SHUTDOWN_SIGNALS, ...SHUTDOWN_SIGNALS]) r.fire(s);
  r.life.ended("closed");
  for (const s of SHUTDOWN_SIGNALS) r.fire(s);
  assert.deepEqual(r.log, ["code 0", "grace 2000", "close", "release"]);
});

test("a signal before anything is served ends at once with 0; what loads afterwards is not reported", () => {
  const r = rig();
  r.fire("SIGTERM");
  assert.deepEqual(r.log, ["exit 0"]);
  assert.equal(r.life.ending(), true);
  r.life.refuse("startup_failed");
  r.fire("SIGTERM");
  assert.deepEqual(r.log, ["exit 0"]);
});

test("every transport end has its exit code; input is released unless it already ended", () => {
  // Exhaustive by type: a new close reason does not compile until it is placed here.
  const codes: Record<StdioCloseReason, 0 | 1> = {
    closed: 0, input_end: 0, output_epipe: 0, input_error: 1, input_closed: 1, input_overrun: 1, input_not_bytes: 1,
    output_error: 1, output_closed: 1, output_stalled: 1, output_backlog: 1, callback_failed: 1,
  };
  for (const [reason, code] of Object.entries(codes) as [StdioCloseReason, 0 | 1][]) {
    const r = rig();
    r.serving();
    const reported = reason !== "closed" && reason !== "input_end";
    if (reported) r.life.diagnostic(reason);
    r.life.ended(reason);
    assert.deepEqual(r.log, [
      ...(reported ? [`stderr ${reason}`] : []), `code ${String(code)}`, "grace 2000", "close", ...(reason === "input_end" ? [] : ["release"]),
    ], reason);
  }
});

test("the first event decides the code: neither a later transport failure nor a later signal replaces it", () => {
  const a = rig();
  a.serving();
  a.fire("SIGTERM");
  a.life.diagnostic("output_error");
  a.life.ended("output_error");
  assert.deepEqual(a.log.filter((l) => l.startsWith("code") || l.startsWith("exit")), ["code 0"]);
  const b = rig();
  b.serving();
  b.life.ended("input_error");
  b.fire("SIGTERM");
  assert.deepEqual(b.log.filter((l) => l.startsWith("code") || l.startsWith("exit")), ["code 1"]);
});

test("an overrun of the grace is reported once and ends the process with 1", () => {
  const r = rig(() => new Promise(() => {}));
  r.serving();
  r.fire("SIGINT");
  r.overrun();
  assert.deepEqual(r.log, ["code 0", "grace 2000", "stderr shutdown_timeout", "exit 1"]);
});

test("a close that rejects is not a fault of its own: the grace still bounds the end", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const r = rig(() => Promise.reject(new Error("SECRET close")));
    r.serving();
    r.fire("SIGINT");
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.deepEqual(r.log, ["code 0", "grace 2000"]);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a fault in any state writes one fixed word and exits 1; it never resumes and never lets a clean code stand", () => {
  for (const event of ["uncaughtException", "unhandledRejection"]) {
    const starting = rig();
    starting.fire(event);
    assert.deepEqual(starting.log, ["stderr fatal", "exit 1"]);
    const serving = rig();
    serving.serving();
    serving.fire(event);
    assert.deepEqual(serving.log, ["stderr fatal", "exit 1"]);
    const ending = rig();
    ending.serving();
    ending.fire("SIGTERM");
    ending.fire(event);
    assert.deepEqual(ending.log.slice(-2), ["stderr fatal", "exit 1"]);
  }
});

test("a refusal writes its code and exits 2, once", () => {
  for (const code of ["arguments_unsupported", "node_unsupported", "environment_refused", "startup_failed"] as const) {
    const r = rig();
    r.life.refuse(code);
    r.life.refuse("startup_failed");
    assert.deepEqual(r.log, [`stderr ${code}`, "exit 2"]);
  }
});

test("a connection that ended while it was being set up is closed as soon as its handle exists", () => {
  const r = rig();
  r.life.diagnostic("input_error");
  r.life.ended("input_error");
  r.serving();
  assert.deepEqual(r.log, ["stderr input_error", "code 1", "grace 2000", "release", "close"]);
});

test("SDK errors: one fixed word however many there are, and silence once the transport failed or the end began", () => {
  const r = rig();
  r.serving();
  for (let i = 0; i < 500; i++) r.life.sdkError();
  assert.deepEqual(r.log, ["stderr sdk_error"]);
  const failed = rig();
  failed.serving();
  failed.life.diagnostic("output_epipe");
  failed.life.sdkError();
  assert.deepEqual(failed.log, ["stderr output_epipe"]);
  const ending = rig();
  ending.serving();
  ending.fire("SIGTERM");
  ending.life.sdkError();
  assert.equal(ending.log.some((l) => l.startsWith("stderr")), false);
  // A failed callback is not a transport failure: the connection is still up.
  const handler = rig();
  handler.serving();
  handler.life.diagnostic("handler_failed");
  handler.life.sdkError();
  assert.deepEqual(handler.log, ["stderr handler_failed", "stderr sdk_error"]);
});

test("every code, reported together, stays within the stderr limits", () => {
  const all: Record<DiagnosticCode, true> = {
    input_error: true, input_closed: true, input_overrun: true, input_not_bytes: true, output_error: true, output_epipe: true,
    output_closed: true, output_stalled: true, output_backlog: true, callback_failed: true, handler_failed: true,
    arguments_unsupported: true, node_unsupported: true, environment_refused: true, startup_failed: true, sdk_error: true,
    fatal: true, shutdown_timeout: true,
  };
  const codes = Object.keys(all);
  assert.ok(codes.length <= LIMITS.stderrLines);
  for (const c of codes) assert.match(c, /^[a-z_]{1,40}$/);
  const r = rig();
  r.serving();
  for (let i = 0; i < 3; i++) for (const c of codes) r.life.diagnostic(c as StdioDiagnostic);
  assert.equal(r.log.length, codes.length);
});

test("start-up refusals: any argument, another Node major, or a refused variable by name; checked in that order", () => {
  const none = (): boolean => false;
  assert.equal(startupRefusal(0, "24.24.0", none), null);
  assert.equal(startupRefusal(0, "24.0.0", none), null);
  assert.equal(startupRefusal(1, "24.24.0", none), "arguments_unsupported");
  for (const v of ["22.19.0", "23.9.0", "25.0.0", "2.4.0", "240.0.0", ""]) assert.equal(startupRefusal(0, v, none), "node_unsupported", v);
  for (const name of REFUSED_ENVIRONMENT) assert.equal(startupRefusal(0, "24.24.0", (n) => n === name), "environment_refused", name);
  assert.equal(startupRefusal(0, "24.24.0", (n) => n === "HTTPS_PROXY" || n === "NODE_OPTIONS"), null);
  assert.equal(startupRefusal(1, "22.0.0", () => true), "arguments_unsupported");
  assert.equal(startupRefusal(0, "22.0.0", () => true), "node_unsupported");
  assert.deepEqual(REFUSED_ENVIRONMENT, ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY", "SSLKEYLOGFILE"]);
});
