# @veraanchor/evidence-client

Typed contracts, strict runtime validation, immutable values and an injected-transport Explorer Dataset client for
public Vera Anchor Dataset evidence. It is the library underneath
[`@veraanchor/evidence-mcp`](https://www.npmjs.com/package/@veraanchor/evidence-mcp), the local MCP server; install that
package if you want tools in an MCP host such as Claude Code.

- ESM only, Node 24, no runtime dependencies, MIT licensed.
- It performs no I/O of its own. You supply the transport and the clock; the library builds every request and
  validates every reply.
- No Vera Anchor account, wallet, key or database is involved. It reads public data only.
- **It verifies nothing.** Search results and resolutions restate what the Vera Anchor Explorer reports. There is no
  verified label, score or report in this package.

```
npm install --save-exact @veraanchor/evidence-client@0.1.0
```

```js
import { createExplorerDatasetClient } from "@veraanchor/evidence-client";

const made = createExplorerDatasetClient({
  transport: { send: myHttpsTransport },        // yours: see "What it is not"
  clock: { now: () => new Date().toISOString() },
  networks: { testnet: { search: true, resolve: true } },   // nothing is on unless you say so
});
if (made.ok) {
  // The network is always named by the caller. The input is validated by the client itself.
  console.log(await made.value.search({ type: "dataset", network: "testnet", q: "genomics" }));
}
```

`0.x` releases may change this API. Pin an exact version.

## What it is

- `parseDatasetRef`, `parseSearchInput`: exact, case-sensitive, no coercion, explicit `testnet | mainnet`.
- `createPublicationObservationSnapshot`: closed Explorer and Mirror source outcomes, required Mirror skips,
  derived checked claims, fixed unchecked claims and limitations. No aggregate, score or verified label.
- `createPublicationObservation({ ref, explorer })`: the pure step behind `resolvePublication`, for adapters. `ref` is the
  requested reference and `explorer` a resolved Explorer source outcome. Another network, key or version is rejected
  as `inconsistent`. The result restates Explorer's report, carries `not_independently_checked` and no time.
- `clientOutcome`, `reportUnavailable`, `staleReference`, `admitNetwork`, `admitOperation`: client gates, never SDK codes.
- `DEFAULT_CAPABILITIES`, `createCapabilities`: nothing is qualified by default, and reports are unsupported. Search and
  resolve are qualified separately on each network: `networks: { testnet: { search: true } }` turns on that one operation
  there and nothing else. `true` for a network means both. Capabilities state each one under
  `networks.<network>.operations`; `enabled` means at least one. An operation that is off returns `denied` /
  `operation_disabled`, or `network_disabled` when its whole network is off, and sends nothing.
- `createExplorerDatasetClient({ transport: { send }, clock: { now }, networks, deadlineMs })`:
  - `search(input, signal?)`: one `GET /v1/datasets?network=N&q=Q&visibility=public&limit=L` page. Exact refs,
    inert bounded title, locally built `https://veraanchor.com/datasets/{key}?network=N` link and
    `not_independently_checked`. Never follows a cursor or Link.
  - `resolve(ref, signal?)`: one `GET /v1/datasets/{key}?network=N`. Active-version snapshot only (not historical
    resolution). Different active version is `stale_reference`. Version publication preferred; a Dataset fallback
    stays Dataset-scoped. No Mirror observation.
  - `resolvePublication(ref, signal?)`: the same single GET and gates as `resolve`. Returns a `publication_resolution`
    holding a publication observation and, separately, the receipt time. Only the requested version while it is active
    and has its own message locator qualifies. Dataset-only, transaction-only or absent publications return the
    `incomplete` client outcome without facts; a different active version returns `stale_reference`. Historical
    versions cannot be resolved.
  - Every request goes to `https://explorer.veraanchor.com` and is built by the client. The trusted transport gets a
    closed request and an `AbortSignal` and returns status, exact headers, raw body bytes, final URL and redirect
    state. The client rejects redirects, a changed final URL, non-JSON, malformed UTF-8, BOM, duplicate JSON keys,
    bodies over 512 KiB and unexpected statuses. No retry, fallback or global fetch.
  - `deadlineMs` (optional, default 10000) is a hard bound on every operation, owned by the client. Only whole numbers
    from 100 through 30000 are accepted (`EXPLORER_DEADLINE_MS`); anything else fails construction. See below.
- Interface types only: `ExplorerTransport` (earlier shape, superseded by `ExplorerHttpTransport`),
  `PublicationObservationResolver`, `NativeReportProvider`.

Every returned value is a fresh, deeply frozen copy. Errors are `{ code, field }` with `field` drawn from the
contract, never from caller input. Upstream fields outside the allowlist are discarded.

## Deadline and cancellation

The deadline starts when an accepted request is about to be sent. The transport's `timeoutMs` is the smaller of 3000 and
the whole milliseconds left. The race is decided once, in this order:

1. The deadline elapsed before `send` settled: `{ kind: "transport", failure: "deadline_exceeded", retryable: true }`. The
   client aborts the transport's signal and returns without waiting for it. A reply that arrives late is dropped unread.
   A later caller abort does not change the outcome. A `send` that settles exactly at the deadline is late. Elapsed
   monotonic time decides this: a timer that the runtime delivers early does not end the operation.
2. `send` settled in time and the caller's signal is aborted before the result is published: `cancelled`.
3. Otherwise the transport's own result, through the usual gates.

A caller abort reaches the transport at once, but `cancelled` is returned only when `send` settles. If the transport
ignores the abort, the outcome is `deadline_exceeded`, because the read may still be running. `timeout` is different:
the transport reported it, or Explorer answered 408 or 504.

Once an operation ends, a `send` promise that is still pending keeps none of the client's state for it alive: no signal,
controller, timer, callback or result. A late rejection is still consumed. The client cannot release what the transport
itself keeps, such as the request, the signal or an open connection.

The client cannot interrupt a transport or clock that blocks the event loop. If `send` blocks past the deadline, the
operation returns late, but still as `deadline_exceeded`. The deadline does not cover a `clock.now` that blocks.

## What it is not

No ambient fetch, Mirror reads, verifier calls, MCP, handles, TTLs, sessions, caches, wall clocks, randomness or
storage. The only ambient capability used is the deadline's timer and monotonic clock, and only while a request is
pending. The transport must enforce origin, address, TLS, redirect, credential, size and timeout policy itself.
Search does not verify. Explorer data is Explorer's claim. A receipt time is when the client received the response,
not origin state or freshness.

## Package contents and development

The published package holds the compiled `dist/` (JavaScript and type declarations), this README and the licence. It has
no install scripts. TypeScript consumers need the `DOM` library or Node declarations for `AbortSignal`.

Tests, type checks and the build run from a source checkout with TypeScript 5.9.3; none of them ships in the package:

- `node --test test/*.test.ts` (the package `test` script; Node runs the TypeScript source directly)
- `tsc -p tsconfig.json` (typecheck, no output)
- `tsc -p tsconfig.build.json` (writes `dist/`, which is not kept in version control and must exist before packing)

## License

MIT. See `LICENSE`.
