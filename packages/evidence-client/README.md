# @veraanchor/evidence-client (private, 0.0.0)

Closed contracts, strict runtime validation, immutable values and an injected-transport Explorer Dataset client
for the public Dataset evidence path. Not published. No runtime dependencies. Requires Node 24. Consumers import the
compiled `dist/`; tests run the TypeScript source through Node's native type stripping.

## What it is

- `parseDatasetRef`, `parseSearchInput`: exact, case-sensitive, no coercion, explicit `testnet | mainnet`.
- `createPublicationObservationSnapshot`: closed Explorer and Mirror source outcomes, required Mirror skips,
  derived checked claims, fixed unchecked claims and limitations. No aggregate, score or verified label.
- `createPublicationObservation({ ref, explorer })`: the pure step behind `resolvePublication`, for adapters. `ref` is the
  requested reference and `explorer` a resolved Explorer source outcome. Another network, key or version is rejected
  as `inconsistent`. The result restates Explorer's report, carries `not_independently_checked` and no time.
- `clientOutcome`, `reportUnavailable`, `staleReference`, `admitNetwork`: client gates, never SDK codes.
- `DEFAULT_CAPABILITIES`, `createCapabilities`: networks disabled, operations and reports unsupported by default.
- `createExplorerDatasetClient({ transport: { send }, clock: { now }, networks })`:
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
- Interface types only: `ExplorerTransport` (Phase 1A, superseded by `ExplorerHttpTransport`),
  `PublicationObservationResolver`, `NativeReportProvider`.

Every returned value is a fresh, deeply frozen copy. Errors are `{ code, field }` with `field` drawn from the
contract, never from caller input. Upstream fields outside the allowlist are discarded.

## What it is not

No ambient fetch, Mirror reads, verifier calls, MCP, handles, TTLs, sessions, caches, clocks, randomness or
storage. The transport must enforce origin, address, TLS, redirect, credential, size and timeout policy itself.
Search does not verify. Explorer data is Explorer's claim. A receipt time is when the client received the response,
not origin state or freshness.

## Test, typecheck and build

From this directory, with the repository's locked TypeScript:

- `node --test test/*.test.ts` (the package `test` script)
- `tsc -p tsconfig.json` (typecheck, no output)
- `tsc -p tsconfig.build.json` (writes `dist/`, which is ignored by Git and must exist before packing)
