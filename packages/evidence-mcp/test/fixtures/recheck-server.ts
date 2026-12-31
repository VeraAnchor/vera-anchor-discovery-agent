// A canned stdio server for recheckExample.test.ts. SYNTHETIC: it reads no network and its replies are evidence of nothing.
// It writes its process ID and every line it receives to a log, so that a test can see exactly what was sent.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

// One answer to a tools/call: an envelope outcome, or a way to misbehave.
export type Answer =
  | { readonly outcome: object; readonly envelope?: object }
  | { readonly raw: string }
  | { readonly fault: "exit" | "hang" | "flood" };

export interface Script {
  readonly log: string;
  readonly protocol?: string;
  // Refuse to start: this text on stderr, exit 2.
  readonly refuse?: string;
  // Ignore the end of input, so that only a kill ends the process.
  readonly stubborn?: boolean;
  // Answers in the order the calls arrive.
  readonly answers: readonly Answer[];
}

export function serve(script: Script): void {
  const note = (entry: object): void => { appendFileSync(script.log, `${JSON.stringify(entry)}\n`); };
  note({ pid: process.pid, env: Object.keys(process.env), args: process.argv.slice(2) });
  if (script.refuse !== undefined) {
    process.stderr.write(script.refuse);
    process.exitCode = 2;
    return;
  }
  if (script.stubborn === true) setInterval(() => {}, 1000);
  const reply = (id: unknown, result: object): void => { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`); };
  let calls = 0;
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line) as { id?: unknown; method: string; params: { name: string; arguments: { network?: string } } };
    note({ message });
    if (message.method === "initialize") {
      reply(message.id, { protocolVersion: script.protocol ?? "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "canned", version: "0" } });
    }
    if (message.method !== "tools/call") return;
    const answer = script.answers[calls++] ?? { fault: "exit" as const };
    if ("raw" in answer) process.stdout.write(answer.raw.replace("$ID", JSON.stringify(message.id)));
    else if ("outcome" in answer) {
      const structuredContent = {
        schemaVersion: "va.evidence-mcp.result.v2", tool: message.params.name, network: message.params.arguments.network ?? "mainnet",
        outcome: answer.outcome, remedy: "none", ...answer.envelope,
      };
      reply(message.id, { structuredContent, content: [{ type: "text", text: JSON.stringify(structuredContent) }], isError: false });
    } else if (answer.fault === "exit") process.exit(1);
    else if (answer.fault === "flood") {
      const more = (): void => { process.stdout.write("x".repeat(65536), more); };
      more();
    }
  });
}
