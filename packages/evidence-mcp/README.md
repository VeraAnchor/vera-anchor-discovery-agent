# @veraanchor/evidence-mcp (private, 0.0.0)

A public, read-only, Dataset-first evidence MCP: the local stdio server `vera-evidence-mcp` and its core. It needs no
account, credentials or configuration. **Dataset search and resolve are enabled on testnet and mainnet** and read the public
Vera Anchor Explorer. Search returns unchecked discovery candidates; resolve returns an unchecked observation of one exact
Dataset version. Neither is verification: verification and reports are unsupported. Not published: it is installed from
locally built tarballs. Not yet tested with third-party MCP clients.

## Install and run

Requires Node 24. Build and pack both packages from the repository root, the client first:

```
npm run build -w @veraanchor/evidence-client
npm run build -w @veraanchor/evidence-mcp
npm pack -w @veraanchor/evidence-client -w @veraanchor/evidence-mcp --pack-destination <dir>
```

Then install both tarballs in one command, in a directory of your own, and start the server through its bin:

```
npm install --ignore-scripts <dir>/veraanchor-evidence-client-0.0.0.tgz <dir>/veraanchor-evidence-mcp-0.0.0.tgz
./node_modules/.bin/vera-evidence-mcp
```

Both are needed because the client is not in a registry. The MCP SDK and its dependencies come from the npm registry.
An MCP client starts the server itself: give it the absolute path of that bin, no arguments and no variables. Started by
hand in a terminal, the server prints nothing and waits for JSON-RPC lines on stdin.

There are no options. The server refuses to start with any argument, on a Node major other than 24, or while one of
`NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `NODE_USE_ENV_PROXY` or `SSLKEYLOGFILE` is set, whatever its value.
Values are never read.

### How it ends

| Event | stderr | Exit code |
|---|---|---|
| End of input | none | 0 |
| `SIGINT`, `SIGTERM` or `SIGHUP`, also while still loading | none | 0 |
| The same or another signal again | none | unchanged |
| The reader of stdout has gone (`EPIPE`) | `output_epipe` | 0 |
| Any other stream or transport failure | its fixed code, such as `input_error` or `output_stalled` | 1 |
| Uncaught exception or unhandled rejection | `fatal` | 1, at once |
| Shutdown not finished after 2,000 ms | `shutdown_timeout` | 1 |
| Start-up refused | `arguments_unsupported`, `node_unsupported`, `environment_refused` or `startup_failed` | 2 |

The first event decides. It stops input, aborts outstanding work and drops replies that were not yet handed to stdout: a
client that wants its answers keeps stdin open until it has read them. A frame already handed over is finished if it is
read within the 2,000 ms. A process killed by `SIGKILL`, or by a signal in its first moments before Node has run any of
this code, ends without any of it.

stdout carries protocol frames only. stderr carries fixed one-word codes and nothing else, each at most once per process.
`sdk_error` means the SDK reported a problem, for example a request for an unknown protocol revision; the connection
continues, and the SDK's text is never shown.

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
- An internal Explorer transport (`src/transportNode.ts` and `src/address.ts`, not exported): one bounded HTTPS GET to the
  fixed Explorer origin. See "Explorer transport" below.
- An internal Mirror transport and observer (`src/mirrorTransport.ts` and `src/mirrorObserver.ts`, not exported): the published
  verifier's message check over bounded reads. **Nothing in the server uses them.** See "Mirror transport and observer" below.
- The executable `vera-evidence-mcp`: `src/cli.ts` (process, start-up checks and Node's network modules),
  `src/lifecycle.ts` (signals, exit codes, shutdown grace) and `src/serve.ts` (production composition). None is exported.

The core takes the Evidence Client, its two parsers, the build identity and the scheduler through structural interfaces.
Only `src/serve.ts`, `src/transportNode.ts` and the two Mirror modules import the client. Importing the entry starts nothing: no
timer, I/O or output, and no server.

There are three runtime dependencies, all pinned exactly: `@veraanchor/evidence-client` 0.0.0 from this repository, which has
none of its own, `@veraanchor/verifier` 0.5.1, and `@modelcontextprotocol/server` 2.6.0. The verifier brings `@noble/hashes`
2.5.0, which it does not load on Node. Only `src/mirrorObserver.ts` imports the verifier, so it is installed with the server
and not loaded by it. The SDK brings `@modelcontextprotocol/core` 2.6.0, `zod` and `@opentelemetry/api`; the repository
lockfile holds them at 4.6.7 and 1.9.1, but an install without a lockfile takes the newest versions the SDK's ranges allow. Only `src/sdkServer.ts` and `src/serve.ts` import the SDK, and the entry loads
neither. The OpenTelemetry package is an API surface the SDK depends on: this package collects no telemetry, registers
no exporter and sends nothing anywhere.

`src/index.ts` is the whole supported surface. Other modules in `dist/` are internal and cannot be imported by path.

## What is not implemented

| Layer | State |
|---|---|
| Core (this package) | implemented, tested offline |
| Stdio transport (internal module) | implemented, tested offline and over real pipes |
| MCP SDK adapter (internal module) | implemented, tested offline against SDK 2.6.0, in process and over real pipes |
| Executable and process lifecycle | implemented, tested offline on Linux, from source and as an installed package |
| Node transport for Explorer reads (internal module) | implemented, tested offline with fakes and over real TLS on loopback. Search and resolve were each run against the public Explorer on both networks before they were enabled, never both enabled in one process |
| Mirror transport and observer (internal modules) | implemented, not wired. Tested offline with synthetic replies and the published verifier. Never run against a real Mirror |
| Verification and reports | not implemented |

A transport must test `signal.aborted`. The downstream abort reason is the string `call_ended`, not an `AbortError`, so a
check on an error name misses it.

## Explorer transport (internal)

`createExplorerHttpTransport({ net, scheduler, onRetryAfter })` gives the Evidence Client its `send`. `net` is Node's DNS, HTTPS
and TLS, passed in by `src/cli.ts`; nothing in it is touched before a qualified read is dispatched.

- **Request:** only the two public reads, exactly as the client builds them, to `https://explorer.veraanchor.com` on port
  443. Anything else is refused before a lookup. The headers are fixed: `Host`, `Accept`, `Accept-Encoding: identity`,
  `Cache-Control: no-cache`, `User-Agent: vera-evidence-mcp`, and Node's `Connection: close`. No cookies or credentials.
- **Address:** A and AAAA records are looked up for each request. One address that is not public refuses the whole answer. The
  connection can use only the checked addresses.
- **TLS:** version 1.2 or later, Node's bundled roots, the fixed name. System roots, proxies and proxy variables are not used,
  so the server cannot read through an inspecting or mandatory proxy.
- **Reply:** redirects are not followed and error bodies are not read. A body is cut off above 524,288 bytes. A content
  coding other than identity is refused, and so is a shared copy whose `Age` is unreadable or has reached the lower of its
  `max-age` and 30 seconds (search) or 60 seconds (resolve).
- **Time:** at most 3,000 ms from lookup to last byte. The end of that time, or a cancellation, stops the lookup, closes the
  socket and settles at once. Every request has its own connection. Nothing is retried or cached.
- **`Retry-After`:** after a 429 no read is sent for 60 seconds, or longer if Explorer names more whole seconds.

`test/live/explorer.ts` checks the real executable against the public Explorer. It is run by hand, sends at most one request
per run, and is part of neither `npm test` nor the package:

```
node test/live/explorer.ts testnet search demo
node test/live/explorer.ts testnet resolve <datasetKey> <datasetVersionId>
```

It qualifies the one named operation in its own child process only. It needs a direct connection to the internet, and the
packages installed as for the tests.

## Mirror transport and observer (internal, not reachable)

`createMirrorObserver({ net, scheduler, onRetryAfter, mayRead })` fills the Evidence Client's publication-observation slot:
`observe({ ref, publication }, signal)`. It has the published verifier read one Hedera message and returns the verifier's own
status and code. No tool, flag or argument leads to it, and `verify` still returns `unsupported`.

- **What it says:** that the message at one network, topic and sequence number has this SHA3-512 digest, length and consensus
  time, according to the Mirror. Not that the message is about the Dataset, nor that any manifest hash or fingerprint is right.
  A successful transaction is a separate fact and is not tied to the message. The message itself is never returned.
- **What is not read:** anything but a message of exactly the named Dataset version. A Dataset-only publication or one without a
  message locator is `not_attempted`. A publication that contradicts its reference is refused.
- **Requests:** at most four GETs to the network's fixed Mirror host, each URL once: the message, a chunk window on either side of
  its own timestamp, and the named transaction. At most two at a time. Address, TLS, header, redirect and connection rules are
  those of the Explorer transport, over the same code. There is no `Age` rule.
- **Limits:** 1,048,576 bytes and 3,000 ms for a read, 2,621,440 bytes and 10,000 ms for an observation. Nothing is retried. After
  the first reply that cannot lead to an observation nothing more is sent. A 429 is reported through `onRetryAfter`, and `mayRead`
  is asked before each GET.
- **Stopping:** a cancellation or the deadline rejects at once, stops live reads and allows no further one. The verifier has no
  signal of its own; its late result is dropped. Every read also has the observation's own limit and tests it by the clock before
  each lookup and connection, so a timer that a busy process delivers late lets nothing start.
- **Malformed replies:** the verifier converts some values before it checks them, and keeps one of several copies of a row. A
  sequence, chunk or group number with a fraction, a transaction ID that is not text, and copies of a chunk that disagree on
  its group or total are therefore withheld from it. Its answer is `MIRROR_RESPONSE_INVALID`.
- **Errors:** what the Mirror did is an outcome. What was decided here is a rejection with a fixed `code` and is never given as the
  Mirror's answer: `cancelled`, `deadline_exceeded`, `scope_invalid`, `egress_denied`, `operation_limit`, `rate_limited`,
  `verifier_failed` or `inconsistent_result`.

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

What a process entry point must do, because this module does not. `src/cli.ts`, `src/lifecycle.ts` and `src/serve.ts` do it:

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
written or dropped, when it is cancelled, or when the connection ends. A reply that is still queued for output has
reached nobody, so its request counts as unanswered until that reply is handed to stdout or cancelled. Notifications
and cancellations are never counted or refused. This limit is separate from the eight execution permits and from the
transport's output queue, and nothing waits in it to run later.

| Situation | Reply |
|---|---|
| A 65th request while 64 are unanswered | `-32603` `Internal error`, with that request's own ID. The call is not run |
| A request whose ID is still unanswered, a queued reply included | `-32600` `Invalid request`, null ID. The original is untouched |
| An invalid envelope that carries an ID | `-32600`, null ID |
| `subscriptions/listen` | `-32601` `Method not found`, with the request's ID |
| A ninth concurrent tool call | tool result `server` / `busy`, as the core defines it |

Known limits, both inherited from the transport's backpressure:

- Bytes still unread in the operating system's pipe have no arrival time. While output is congested the transport
  stops reading, so that wait is not counted against the budget.
- For the same reason a cancellation still unread in the pipe is seen only when reading resumes, which can be after
  the reply was written.

## Qualification state

| | testnet | mainnet |
|---|---|---|
| Search | enabled | enabled |
| Resolve | enabled | enabled |

- **Search:** one request, to the network the caller names. No network is assumed, and none is tried in place of another.
- **Resolve:** one request, for the exact network, Dataset key and version UUID the caller names. Explorer serves only the
  active version, so an earlier one cannot be resolved. No other network, version or publication is used in its place.

  | Explorer reports | Outcome |
  |---|---|
  | The named version, active and enabled, with its own publication | `publication_resolution`, always `not_independently_checked` |
  | A disabled Dataset, or one that is not public | `denied` / `public_scope_denied` |
  | Another active version | `stale_reference` / `active_version_changed`. The newer version is not named: search again |
  | The named version, but no usable publication of its own | `incomplete`, with the reason |
  | No `is_disabled` value | `unavailable` / `enabled_state_unavailable`. The value is never assumed |

  A refusal carries no publication facts and no other identity.
- **Tested how:** successful resolution was observed on the public Explorer on both networks. The disabled and superseded
  cases were tested offline with synthetic replies only, because no such public Dataset was available.
- **Flags:** constants in the source; no argument, variable or file changes them. `capabilitiesVersion` changes with them
  and is now `va.evidence-mcp.capabilities.v4`.
- **Operations:** search and resolve are qualified separately on each network, and a call for one that is off sends
  nothing. `vera.get_capabilities` states each one under `client.networks.<network>.operations`. A tool's `state` there is
  `available` once its operation is qualified on at least one network. The server does not start if the client and the
  gate disagree on any of the four.
- **Verification and reports:** unsupported. Both tools validate the reference, then return an explicit `unsupported`
  outcome and perform no check.

## Assurance limits

Search results are unchecked discovery candidates. Resolution restates what Explorer reports about one exact Dataset
version. Neither is verification, and no output says so. Explorer data is Explorer's claim.

## Develop

Requires Node 24 and the repository's locked development dependencies. From the repository root:

- `npm run test -w @veraanchor/evidence-mcp`: runs the TypeScript tests directly in Node.
- `npm run typecheck -w @veraanchor/evidence-mcp`: checks `src/` without host declarations, `cli.ts` excepted, then all of
  `src/` and `test/` with the Node declarations. Tests and typecheck read the client's source and need no build of it.
- `npm run build -w @veraanchor/evidence-mcp`: writes JavaScript and declarations for `src/` to `dist/`. It needs the
  client's own `dist/`, so build `@veraanchor/evidence-client` first.

All three need the locked `@veraanchor/verifier` installed.

**Build before you pack.** `dist/` is ignored by Git and nothing builds it automatically: there are no install, prepare or
pack hooks. `npm pack` without a build produces a tarball with no code. The build does not remove old files, so delete
`dist/` first when a source file was renamed or removed.

TypeScript consumers need the `DOM` library or Node declarations for `AbortSignal`.
