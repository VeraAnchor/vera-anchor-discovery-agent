# @veraanchor/evidence-mcp (private, 0.0.0)

The core of a public, read-only, Dataset-first evidence MCP, with an internal stdio transport and an internal adapter
for the MCP SDK. It is **not** yet an MCP server you can run: there is no executable and no network transport, and
nothing to add to an MCP client. Nothing in the package starts the transport or the adapter. Not published.

## What is implemented

- Five fixed tool descriptors with closed input and output schemas.
- `createCore(deps)`: argument validation, qualification gate, eight permits without a queue, rate limit and cooldown,
  a ten-second budget from intake, cancellation, and a closed deterministic projection of every outcome.
- Stream-independent frame guards: `createInboundGuard`, `createInFlight`, `encodeOutbound`, `fitToolResponse` and
  `rpcErrorMessage`.
- An internal stdio transport (`src/stdio.ts`, not exported): bounded line framing over injected byte streams, the
  frame guards, bounded output with backpressure and a stall cutoff. See "Stdio transport" below.
- An internal MCP SDK adapter (`src/sdkServer.ts`, not exported): the core served through
  `@modelcontextprotocol/server` over that transport. See "MCP SDK adapter" below.

The Evidence Client, its two parsers, the build identity and the scheduler are injected through structural interfaces.
The package never imports the client. Importing the entry starts nothing: no timer, I/O or output.

There is one runtime dependency, `@modelcontextprotocol/server`, pinned exactly at 2.6.0. It brings
`@modelcontextprotocol/core` 2.6.0, `zod` and `@opentelemetry/api`; the repository lockfile holds them at 4.6.7 and
1.9.1. Only `src/sdkServer.ts` imports the SDK, and the entry does not load it. The OpenTelemetry package is an API
surface the SDK depends on: this package collects no telemetry, registers no exporter and sends nothing anywhere.

`src/index.ts` is the whole supported surface. Other modules in `dist/` are internal and cannot be imported by path.

## What is not implemented

| Layer | State |
|---|---|
| Core (this package) | implemented, tested offline |
| Stdio transport (internal module) | implemented, tested offline and over real pipes |
| MCP SDK adapter (internal module) | implemented, tested offline against SDK 2.6.0, in process and over real pipes |
| Node transport for Explorer reads | not implemented |
| Executable and process lifecycle | not implemented |

A transport must test `signal.aborted`. The downstream abort reason is the string `call_ended`, not an `AbortError`, so a
check on an error name misses it.

## Stdio transport (internal)

`createStdioTransport({ source, sink, isStrictJsonText, scheduler, diagnostic? })` returns `start`, `send`, `close` and
the `onmessage`, `onerror` and `onclose` callbacks. It moves and guards bytes only. Method routing, request tracking,
cancellation semantics and protocol results belong to the MCP SDK adapter; tool semantics, admission and deadlines
belong to the core. It imports no host module: the streams are structural types that Node's `Readable` and `Writable`
satisfy, and time comes from the injected scheduler.

- **Input:** one JSON-RPC message per LF-terminated line, at most 16,384 bytes without the LF (a CR counts). Refused
  lines are answered by the transport with the fixed null-ID `-32700` or `-32600`. Each accepted message is delivered
  once, in order, with `{ id, cancels, limitInexact, receivedAt }`.
- **Output:** one write per frame, at most 524,288 bytes plus the LF, one frame in the sink at a time. At most 128
  frames and 4,194,304 bytes wait behind it; more ends the connection. Nothing is truncated.
- **Pressure:** while output is congested the source is paused, and received lines that would cause output wait.
  Notifications already received, cancellations included, still pass until a waiting line precedes them.
- **Stall:** 30,000 ms without a write callback or drain while output is outstanding ends the connection.
- **End:** `close()`, end of input or any stream failure discards the unfinished line and unsent frames, rejects their
  sends and calls `onclose` once with a fixed reason.

What the later process entry point must do, because this module does not:

- Register signal handlers, choose exit codes and run the shutdown grace period.
- Release stdin after `onclose` when input is still open: a paused stdin pipe alone keeps a Node process alive.
- Handle stream errors after a clean close; the transport holds no listener then. After an output failure it leaves
  one inert `error` listener on the sink until the sink closes.
- Map diagnostic codes to stderr lines within the stderr limits, and keep everything else off stdout.
- Know that the stall cutoff cannot fire inside a blocking write. Pipes are asynchronous on Linux; a terminal or a
  file as stdout is written synchronously by Node.
- Treat the message of an error given to the SDK's `onerror` option as untrusted text: report a fixed code, never
  the message.

## MCP SDK adapter (internal)

`createSdkServing(core, transport, identity, { onEnd? })` returns `{ adapter, factory }`. The entry point builds the
core first, then calls the SDK's `serveStdio(factory, { transport: adapter.transport })`, which starts the transport
itself. The SDK owns revision choice, `initialize`, `server/discover`, `ping` and envelope checks. The core owns every
tool decision; the adapter has no other route to a tool. Protocol revisions observed in tests: 2026-07-28, and
2025-11-25 through `initialize`.

- **Tools:** the five descriptors are listed with their frozen schemas, through the SDK's low-level handlers. The
  SDK's validator is inert: the core validates, and it receives the peer's own argument object, not the SDK's copy.
- **Errors:** every JSON-RPC error is rebuilt from its code with the fixed message. Text the SDK generated, error
  data and anything a peer sent never reach the output. The supported-revision list on `-32022` is kept.
- **Identity:** the peer's ID is restored exactly; the string `"1"` and the number `1` are different requests. The
  adapter does this itself, so `createInFlight` is not used here.
- **Cancellation:** a matching `notifications/cancelled` aborts the call and withholds its reply, even one already
  queued for output. The tracking entry is released at once. The core keeps the execution permit until the work
  underneath has stopped. A cancellation of `initialize` is ignored.
- **Deadline:** the ten-second budget runs from `receivedAt`, the time the transport completed the request's line, on
  the scheduler's clock. Time spent waiting for the SDK or behind congested output counts. A request whose budget is
  already spent is answered `deadline_exceeded` without a client call or a token. No tool argument can set this time.

Unanswered requests are limited to 64, `initialize` included. A request leaves the count when its reply has been
written or dropped, when it is cancelled, or when the connection ends. Notifications and cancellations are never
counted or refused. This limit is separate from the eight execution permits and from the transport's output queue,
and nothing waits in it to run later.

| Situation | Reply |
|---|---|
| A 65th request while 64 are unanswered | `-32603` `Internal error`, with that request's own ID. The call is not run |
| A request whose ID is still unanswered | `-32600` `Invalid request`, null ID. The original is untouched |
| An invalid envelope that carries an ID | `-32600`, null ID |
| `subscriptions/listen` | `-32601` `Method not found`, with the request's ID |
| A ninth concurrent tool call | tool result `server` / `busy`, as the core defines it |

Known limits, both inherited from the transport's backpressure:

- Bytes still unread in the operating system's pipe have no arrival time. While output is congested the transport
  stops reading, so that wait is not counted against the budget.
- For the same reason a cancellation still unread in the pipe is seen only when reading resumes, which can be after
  the reply was written.

## Qualification state

- **Networks:** testnet and mainnet are both `not_qualified`. Search and resolve return `denied` / `network_disabled`
  without calling the client. The flags are constants in the source; no argument, variable or file changes them.
- **Verification and reports:** unsupported. Both tools validate the reference, then return an explicit `unsupported`
  outcome and perform no check.

## Assurance limits

Search results are unchecked discovery candidates. Resolution, once qualified, restates what Explorer reports about one
exact Dataset version. Neither is verification, and no output says so. Explorer data is Explorer's claim.

## Develop

Requires Node 24 and the repository's locked development dependencies. From the repository root:

- `npm run test -w @veraanchor/evidence-mcp`: runs the TypeScript tests directly in Node.
- `npm run typecheck -w @veraanchor/evidence-mcp`: checks `src/`, then `src/` and `test/` with the Node declarations.
- `npm run build -w @veraanchor/evidence-mcp`: writes JavaScript and declarations for `src/` to `dist/`.

**Build before you pack.** `dist/` is ignored by Git and nothing builds it automatically: there are no install, prepare or
pack hooks. `npm pack` without a build produces a tarball with no code. The build does not remove old files, so delete
`dist/` first when a source file was renamed or removed.

TypeScript consumers need the `DOM` library or Node declarations for `AbortSignal`.
