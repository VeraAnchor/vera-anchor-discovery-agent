// Process lifecycle of the executable: startup refusals, signals, exit codes, the shutdown grace and what may appear on
// stderr (R:81, R:89). A state machine over an injected host: this module touches no process, stream or timer itself.
//
// The first event decides how the process ends. Later signals and later ends change nothing. Only a fault or an
// overrun of the grace still turns the exit code to 1, and both end the process at once.
import { LIMITS } from "./schemas.ts";
import type { StdioCloseReason, StdioDiagnostic } from "./stdio.ts";

export type StartupRefusal = "arguments_unsupported" | "node_unsupported" | "environment_refused" | "startup_failed";

// Closed set. Nothing else is ever written to stderr: no input, error text, stack or path.
export type DiagnosticCode = StdioDiagnostic | StartupRefusal | "sdk_error" | "fatal" | "shutdown_timeout";

export type ExitCode = 0 | 1 | 2;

export const SHUTDOWN_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP"] as const);

// Variables that weaken or redirect TLS, or log its keys. Only their presence is looked at, never a value (S:162-164).
export const REFUSED_ENVIRONMENT: readonly string[] = Object.freeze([
  "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY", "SSLKEYLOGFILE",
]);

const NODE_MAJOR = "24";

export function startupRefusal(
  argumentCount: number, nodeVersion: string, hasVariable: (name: string) => boolean,
): StartupRefusal | null {
  if (argumentCount !== 0) return "arguments_unsupported";
  if (nodeVersion.split(".")[0] !== NODE_MAJOR) return "node_unsupported";
  return REFUSED_ENVIRONMENT.some(hasVariable) ? "environment_refused" : null;
}

export interface LifecycleHost {
  on(event: string, listener: () => void): void;
  // One line, without its LF. Must not throw.
  writeDiagnostic(line: string): void;
  // The code used once nothing keeps the process alive.
  setExitCode(code: ExitCode): void;
  // Ends the process now.
  exit(code: ExitCode): void;
  // Input that is still open would keep the process alive.
  releaseInput(): void;
  // A timer that does not keep the process alive.
  setGraceTimer(fn: () => void, ms: number): void;
}

export interface Lifecycle {
  // Registers the signal and fault listeners. They stay until the process ends, so that a repeated signal is inert
  // instead of falling back to the default action.
  install(): void;
  ending(): boolean;
  // Startup did not succeed: one line, exit 2. Nothing was served.
  refuse(code: StartupRefusal): void;
  // The connection is served. `close` is the SDK handle's close, which closes the transport.
  attach(close: () => Promise<void>): void;
  // The transport's fixed code.
  diagnostic(code: StdioDiagnostic): void;
  // The SDK's error callback fired. It is given no argument: the text is untrusted and is never read.
  sdkError(): void;
  // The transport ended. Called once, after the SDK was told.
  ended(reason: StdioCloseReason): void;
}

// An ordinary end of the connection. A peer that stopped reading has gone, which is not a fault here (R:81).
const CLEAN_ENDS: readonly StdioCloseReason[] = ["closed", "input_end", "output_epipe"];

export function createLifecycle(host: LifecycleHost): Lifecycle {
  let state: "starting" | "serving" | "ending" = "starting";
  let close: (() => Promise<void>) | null = null;
  let transportFailed = false;
  // A peer can provoke some codes any number of times. Each is written once, so the closed set bounds the output.
  const reported = new Set<DiagnosticCode>();

  function report(code: DiagnosticCode): void {
    if (reported.has(code)) return;
    reported.add(code);
    host.writeDiagnostic(code);
  }

  function abandon(code: DiagnosticCode, exit: ExitCode): void {
    state = "ending";
    report(code);
    host.exit(exit);
  }

  // Asks the connection to close, then lets the process end by itself: a frame already handed to stdout can finish.
  function closeConnection(): void {
    const run = close;
    close = null;
    // A close that fails or never settles leaves the grace timer to end the process.
    if (run !== null) run().catch(() => {});
  }

  function shutdown(code: ExitCode): void {
    if (state === "ending") return;
    state = "ending";
    host.setExitCode(code);
    host.setGraceTimer(() => { abandon("shutdown_timeout", 1); }, LIMITS.shutdownGraceMs);
    closeConnection();
  }

  const onSignal = (): void => {
    if (state !== "starting") { shutdown(0); return; }
    // Nothing is served yet, so there is nothing to close or to wait for.
    state = "ending";
    host.exit(0);
  };
  const onFault = (): void => { abandon("fatal", 1); };

  return Object.freeze({
    install(): void {
      for (const signal of SHUTDOWN_SIGNALS) host.on(signal, onSignal);
      // Not a recovery: the listener replaces Node's report, which prints the error and its stack, and always exits.
      host.on("uncaughtException", onFault);
      host.on("unhandledRejection", onFault);
    },
    ending: (): boolean => state === "ending",
    refuse(code: StartupRefusal): void { if (state !== "ending") abandon(code, 2); },
    attach(closeHandle: () => Promise<void>): void {
      close = closeHandle;
      if (state === "starting") state = "serving";
      // The connection already ended while it was being set up.
      else closeConnection();
    },
    diagnostic(code: StdioDiagnostic): void {
      if (code !== "handler_failed") transportFailed = true;
      report(code);
    },
    sdkError(): void {
      // The SDK repeats a transport failure, and reports replies that a shutdown withheld.
      if (state !== "ending" && !transportFailed) report("sdk_error");
    },
    ended(reason: StdioCloseReason): void {
      shutdown(CLEAN_ENDS.includes(reason) ? 0 : 1);
      if (reason !== "input_end") host.releaseInput();
    },
  });
}
