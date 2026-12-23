// Real pipes: one local child running test/fixtures/stdio-child.ts on this Node binary. No shell, an empty
// environment, bounded time and output. Proves framing across the operating system's pipes, stdout purity, pressure
// from a peer that does not read, and teardown at end of input and at a broken pipe.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-child.ts", import.meta.url));
const TIME_LIMIT_MS = 20000;
const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;
const PARSE = '{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}';
const INVALID = '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request"}}';

interface Exit { code: number | null; signal: string | null; stdout: string; stderr: string; killed: boolean }

function launch(args: string[] = [FIXTURE]) {
  const child = spawn(process.execPath, args, { env: {}, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let bytes = 0;
  let killed = false;
  let reading = false;
  const waiters: (() => void)[] = [];
  const kill = (): void => { killed = true; child.kill("SIGKILL"); };
  const timer = setTimeout(kill, TIME_LIMIT_MS);
  const collect = (list: Buffer[]) => (chunk: Buffer): void => {
    list.push(chunk);
    bytes += chunk.length;
    if (bytes > OUTPUT_LIMIT_BYTES) kill();
    for (const wake of waiters.splice(0)) wake();
  };
  child.stderr.on("data", collect(err));
  child.stdin.on("error", () => {});
  const stdout = (): string => Buffer.concat(out).toString("utf8");
  const exit = new Promise<Exit>((resolve) => {
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      for (const wake of waiters.splice(0)) wake();
      resolve({ code, signal, stdout: stdout(), stderr: Buffer.concat(err).toString("utf8"), killed });
    });
  });
  return {
    child,
    exit,
    // Reading the child's stdout starts only when asked, so a test can first let the pipe fill.
    read(): void { if (!reading) { reading = true; child.stdout.on("data", collect(out)); } },
    lines(): string[] { const text = stdout(); return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").slice(0, -1); },
    // Resolves once `count` complete lines arrived, or when the child has gone.
    async until(count: number): Promise<void> {
      this.read();
      while (this.lines().length < count && child.exitCode === null && !killed) {
        await new Promise<void>((resolve) => { waiters.push(resolve); });
      }
    },
    write(data: string | Buffer): Promise<void> {
      return new Promise((resolve) => { child.stdin.write(data, () => { resolve(); }); });
    },
  };
}

const request = (id: unknown, method = "ping", params?: object): string => `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) })}\n`;
const echo = (id: unknown, method = "ping"): string => JSON.stringify({ jsonrpc: "2.0", id, result: { method, idType: typeof id, timed: true, pad: "" } });

test("real pipes: fragmented and coalesced frames, refusals, pure stdout and a clean exit at end of input", async () => {
  const c = launch();
  const input = Buffer.concat([
    Buffer.from(request(1) + request("1") + request("é€😀", "naïve 証拠")),
    Buffer.from("\n{bad\n" + '{"a":1,"a":2}\n' + "[]\n"),
    Buffer.from(`${"x".repeat(16385)}\n`),
    Buffer.from(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }) + "\r\n"),
    Buffer.from('{"jsonrpc":"2.0","id":9007199254740993,"method":"ping"}\n' + request(2)),
  ]);
  // One write for a third of it, then single bytes across a multibyte boundary, then the rest in uneven pieces.
  const third = Math.floor(input.length / 3);
  await c.write(input.subarray(0, 40));
  for (let i = 40; i < 120; i++) await c.write(input.subarray(i, i + 1));
  await c.write(input.subarray(120, third));
  for (let at = third; at < input.length; at += 7001) await c.write(input.subarray(at, at + 7001));
  const expected = [echo(1), echo("1"), echo("é€😀", "naïve 証拠"), PARSE, PARSE, INVALID, INVALID, INVALID, echo(2)];
  await c.until(expected.length);
  assert.deepEqual(c.lines(), expected);
  // A partial frame is pending when input ends: it is discarded and nothing more is written.
  await c.write('{"jsonrpc":"2.0","id":3,"method":"pi');
  c.child.stdin.end();
  const exit = await c.exit;
  assert.equal(exit.killed, false);
  assert.deepEqual([exit.code, exit.signal], [0, null]);
  assert.equal(exit.stderr, "");
  assert.equal(exit.stdout, `${expected.join("\n")}\n`);
});

test("real pipes: a peer that does not read holds the child back without loss, and reading resumes it", async () => {
  const c = launch();
  const count = 24;
  const size = 300000;
  // About 7 MiB of replies against a pipe that holds far less. Nothing is read until every request is written.
  for (let id = 0; id < count; id++) await c.write(request(id, "big", { size }));
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  assert.equal(c.child.exitCode, null);
  await c.until(count);
  const lines = c.lines();
  assert.equal(lines.length, count);
  lines.forEach((line, id) => {
    const message = JSON.parse(line) as { id: number; result: { pad: string; method: string } };
    assert.equal(message.id, id);
    assert.equal(message.result.method, "big");
    assert.equal(message.result.pad.length, size);
  });
  // Still in step after the pressure.
  await c.write(request("after"));
  await c.until(count + 1);
  assert.equal(c.lines()[count], echo("after"));
  c.child.stdin.end();
  const exit = await c.exit;
  assert.equal(exit.killed, false);
  assert.deepEqual([exit.code, exit.signal], [0, null]);
  assert.equal(exit.stderr, "");
});

test("real pipes: a peer that closes its reading end ends the child with one fixed diagnostic", async () => {
  const c = launch();
  await c.write(request(1));
  await c.until(1);
  assert.deepEqual(c.lines(), [echo(1)]);
  c.child.stdout.destroy();
  // Input stays open: the child must leave on the broken pipe alone.
  for (let id = 2; id < 6; id++) await c.write(request(id));
  const exit = await c.exit;
  assert.equal(exit.killed, false);
  assert.deepEqual([exit.code, exit.signal], [3, null]);
  assert.equal(exit.stderr, "output_epipe\n");
});

test("real pipes: end of input with nothing sent ends the child silently", async () => {
  const c = launch();
  c.read();
  c.child.stdin.end();
  const exit = await c.exit;
  assert.equal(exit.killed, false);
  assert.deepEqual([exit.code, exit.signal, exit.stdout, exit.stderr], [0, null, "", ""]);
});

// A separate process with Node's default handling of unhandled rejections and no listener of its own: one escaped
// rejection would end it with exit code 1 and a stack on stderr. Synthetic streams, fixed inline script, no input.
test("default rejection handling: asynchronous diagnostic, error and close callback failures do not end the process", async () => {
  const script = `
import { EventEmitter } from "node:events";
const { createStdioTransport } = await import(${JSON.stringify(new URL("../src/stdio.ts", import.meta.url).href)});
const { isStrictJsonText } = await import(${JSON.stringify(new URL("../../evidence-client/src/index.ts", import.meta.url).href)});
const out = {};
for (const role of ["diagnostic", "onerror", "onclose"]) {
  const source = Object.assign(new EventEmitter(), { pause() {}, resume() {} });
  const sink = Object.assign(new EventEmitter(), { write() { return true; } });
  const seen = [];
  const fail = async () => { throw new Error("MARKER-ASYNC"); };
  const transport = createStdioTransport({
    source, sink, isStrictJsonText, scheduler: { now: () => 0, set: () => 0, clear: () => {} },
    diagnostic: (code) => { seen.push(code); return role === "diagnostic" ? fail() : undefined; },
  });
  transport.onmessage = () => {};
  transport.onerror = role === "onerror" ? fail : () => {};
  transport.onclose = role === "onclose" ? fail : () => {};
  await transport.start();
  source.emit("error", new Error("MARKER-INPUT"));
  for (let i = 0; i < 5; i++) await new Promise((resolve) => { setImmediate(resolve); });
  out[role] = seen;
}
process.stdout.write(JSON.stringify(out));
`;
  const c = launch(["--input-type=module", "-e", script]);
  c.read();
  c.child.stdin.end();
  const exit = await c.exit;
  assert.equal(exit.killed, false);
  assert.deepEqual([exit.code, exit.signal], [0, null]);
  assert.equal(exit.stderr, "");
  assert.deepEqual(JSON.parse(exit.stdout), {
    diagnostic: ["input_error"], onerror: ["input_error", "handler_failed"], onclose: ["input_error", "handler_failed"],
  });
});
