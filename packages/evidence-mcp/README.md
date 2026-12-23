# @veraanchor/evidence-mcp (private, 0.0.0)

The transport-neutral core of a public, read-only, Dataset-first evidence MCP. It is a library for this repository's
later Node transport and MCP adapter. It is **not** an MCP server: there is no executable, stdio loop, network transport
or MCP SDK integration here yet, and nothing to add to an MCP client. Not published.

## What is implemented

- Five fixed tool descriptors with closed input and output schemas.
- `createCore(deps)`: argument validation, qualification gate, eight permits without a queue, rate limit and cooldown,
  a ten-second budget from intake, cancellation, and a closed deterministic projection of every outcome.
- Stream-independent frame guards: `createInboundGuard`, `createInFlight`, `encodeOutbound`, `fitToolResponse` and
  `rpcErrorMessage`.

The Evidence Client, its two parsers, the build identity and the scheduler are injected through structural interfaces.
The package has no runtime dependencies and never imports the client. Importing it starts nothing: no timer, I/O or output.

`src/index.ts` is the whole supported surface. Other modules in `dist/` are internal and cannot be imported by path.

## What is not implemented

| Layer | State |
|---|---|
| Core (this package) | implemented, tested offline |
| Node transport for Explorer reads | not implemented |
| MCP SDK adapter, stdio and process lifecycle | not implemented |

A transport must test `signal.aborted`. The downstream abort reason is the string `call_ended`, not an `AbortError`, so a
check on an error name misses it.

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
