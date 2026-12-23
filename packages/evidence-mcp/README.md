# @veraanchor/evidence-mcp (private, 0.0.0)

The transport-neutral core of a public, read-only, Dataset-first evidence MCP. It is a library for this repository's
later MCP adapter. It is **not** an MCP server: there is no executable, network transport or MCP SDK integration here
yet, and nothing to add to an MCP client. An internal stdio transport exists but nothing starts it. Not published.

## What is implemented

- Five fixed tool descriptors with closed input and output schemas.
- `createCore(deps)`: argument validation, qualification gate, eight permits without a queue, rate limit and cooldown,
  a ten-second budget from intake, cancellation, and a closed deterministic projection of every outcome.
- Stream-independent frame guards: `createInboundGuard`, `createInFlight`, `encodeOutbound`, `fitToolResponse` and
  `rpcErrorMessage`.
- An internal stdio transport (`src/stdio.ts`, not exported): bounded line framing over injected byte streams, the
  frame guards, bounded output with backpressure and a stall cutoff. See "Stdio transport" below.

The Evidence Client, its two parsers, the build identity and the scheduler are injected through structural interfaces.
The package has no runtime dependencies and never imports the client. Importing it starts nothing: no timer, I/O or output.

`src/index.ts` is the whole supported surface. Other modules in `dist/` are internal and cannot be imported by path.

## What is not implemented

| Layer | State |
|---|---|
| Core (this package) | implemented, tested offline |
| Stdio transport (internal module) | implemented, tested offline and over real pipes; not yet compiled against the MCP SDK |
| Node transport for Explorer reads | not implemented |
| MCP SDK adapter, executable and process lifecycle | not implemented |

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
- Use `createInFlight` for duplicate request IDs.
- Decide how `receivedAt` reaches the call budget. The core samples its own clock when `call()` runs and has no option
  for an earlier intake time yet, so time a request spent held behind congested output is not counted today.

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
