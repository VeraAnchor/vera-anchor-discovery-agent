// Test-only child for stdioPipe.test.ts. Synthetic: it wires the stdio transport to this process's own pipes and
// answers every request with an echo. It is not an MCP server and performs no evidence operation, file access or
// network call. Diagnostics go to stderr as fixed code words only.
import { isStrictJsonText } from "../../../evidence-client/src/index.ts";
import { createStdioTransport } from "../../src/stdio.ts";

const transport = createStdioTransport({
  source: process.stdin,
  sink: process.stdout,
  isStrictJsonText,
  scheduler: {
    now: () => performance.now(),
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (timer) => { clearTimeout(timer as NodeJS.Timeout); },
  },
  diagnostic: (code) => { process.stderr.write(`${code}\n`); },
});

transport.onmessage = (message, info) => {
  if (info.id === undefined) return;
  const { method, params } = message as { method?: unknown; params?: { size?: unknown } };
  const size = method === "big" && typeof params?.size === "number" ? params.size : 0;
  const result = { method, idType: typeof info.id, timed: Number.isFinite(info.receivedAt), pad: "a".repeat(size) };
  transport.send({ jsonrpc: "2.0", id: info.id, result }).catch(() => {});
};

// No exit call: the process must end by itself once the pipes are released. The transport pauses stdin and removes
// its listeners, but it does not own the stream: when input is still open (any ending but end of input), the entry
// point has to let go of it. A paused stdin pipe alone keeps a Node process alive.
transport.onclose = (reason) => {
  process.exitCode = reason === "input_end" ? 0 : 3;
  if (reason !== "input_end") process.stdin.destroy();
};

await transport.start();
