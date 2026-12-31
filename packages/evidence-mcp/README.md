# @veraanchor/evidence-mcp

Someone cited a Vera Anchor Dataset. Check whether Explorer still lists that exact version as the active one, and what
Hedera's public Mirror Node reports for the message it names.

This is a local, read-only [Model Context Protocol](https://modelcontextprotocol.io) server for **public Vera Anchor
Dataset evidence**. It runs on your machine over stdio and gives an MCP host three things, on Hedera testnet and mainnet:

1. **Search** the public Vera Anchor Explorer for Datasets.
2. **Resolve** one exact Dataset version to the publication record Explorer reports for it.
3. **Observe** that publication: read the one Hedera consensus message the record names from the public Hedera Mirror
   Node, and report its topic, sequence number, consensus timestamp, length and SHA3-512 digest.

**An observation is not verification.** Nothing here checks a Dataset's files, contents, owner or authenticity, and
nothing ties the observed message to the Dataset. Verification reports are not available in this release.

No Vera Anchor account, API key, wallet or database is needed, and the server has no configuration. It only reads
public data.

**Where to start**

| You want to | Go to |
|---|---|
| Recheck a citation, or try one with a known example | Steps 1 and 2 of the [quick start](#quick-start-with-claude-code), then [Recheck a citation you received](#recheck-a-citation-you-received) |
| Recheck a citation from a file, without an assistant | [Recheck from a script or CI](#recheck-from-a-script-or-ci) |
| Look for public Datasets | The whole [quick start](#quick-start-with-claude-code) |
| Cite a version so that others can recheck it | [Write a citation](#write-a-citation) |
| Know what a result does and does not mean | [What you need to know](#what-you-need-to-know) |

## Quick start with Claude Code

**You need:** Node.js 24 with `npx` on the `PATH` that Claude Code uses, and a direct internet connection (no
TLS-inspecting or mandatory proxy).

**1. Fetch the package once.** This downloads it into the npm cache, starts the server with no input and lets it exit.
It prints nothing and should return to the prompt:

```sh
npx -y --ignore-scripts @veraanchor/evidence-mcp@0.1.2 < /dev/null
```

Doing this first keeps the download out of Claude Code's server start-up time limit.

**2. Register the server:**

```sh
claude mcp add --transport stdio vera-evidence -- npx -y --ignore-scripts @veraanchor/evidence-mcp@0.1.2
```

Always name the exact version. The package pins every dependency, direct and transitive, through its published
`npm-shrinkwrap.json`, and runs no install scripts. `npx` asks the npm registry for the package's metadata at every
start; the controlled installation below starts without contacting the registry.

**3. First call.** Start Claude Code and run `/mcp`: `vera-evidence` should be connected with five tools. Then ask:

> Call vera.get_capabilities and tell me what is supported on testnet and on mainnet.

Expect `va.evidence-mcp.capabilities.v5`, server version `0.1.2`, search and resolve supported on both networks, both
networks `supported` under `observation.networks`, and `vera.build_verification_report` listed as `unsupported`. Read
`observation.networks` for publication observation: the nested `client` block describes the underlying library alone
and reports `observe` as not implemented.

**4. Search, resolve, observe.** If you already hold a citation, skip the search and
[recheck it](#recheck-a-citation-you-received). Otherwise, for example:

> Search testnet for datasets matching "genomics" and list each candidate with its exact key and version ID. Resolve
> the first one using exactly the reference the search returned, then observe its publication with the handle from
> that resolve. Show what Explorer claims and what the Mirror reported as separate parts, and list what was not checked.

Claude makes three tool calls. Claude Code shows the tools as `mcp__vera-evidence__vera_search_public_evidence` and
so on; approve each call.

| Step | Tool | Input | Result |
|---|---|---|---|
| Search | `vera.search_public_evidence` | `{ "type": "dataset", "network": "testnet", "q": "genomics", "limit": 10 }` | `search_results`: up to 20 candidates, each with `datasetKey` and `datasetVersionId` |
| Resolve | `vera.resolve_public_evidence` | `{ "type": "dataset", "network": "testnet", "datasetKey": "<key>", "datasetVersionId": "<uuid>" }` | `publication_resolution` and a `resolutionHandle` |
| Observe | `vera.verify_public_evidence` | `{ "resolutionHandle": "<handle>", "mode": "publication_observation" }` | `publication_observation`: an `explorer` block and a `mirror` block |

What the search returns depends on what is public on that network at the time. An empty result is a valid answer.

### Controlled installation

For a pinned, inspectable install, or a host that does not have `npx` on its `PATH`, install into a directory of your
own and point the host at absolute paths:

```sh
mkdir vera-evidence && cd vera-evidence
npm init -y
npm install --save-exact --ignore-scripts @veraanchor/evidence-mcp@0.1.2
claude mcp add --transport stdio vera-evidence -- "$(command -v node)" "$PWD/node_modules/@veraanchor/evidence-mcp/dist/cli.js"
```

The server starts without npm and without network access; it contacts the network only when a tool call asks for a read.
`npm ci --ignore-scripts` from the resulting `package-lock.json` reproduces the same tree elsewhere.

## Cite an exact Dataset version

An Explorer link opens whichever version is active at the time. To cite one version, share the link together with the
four-field reference that `vera.resolve_public_evidence` takes. Anyone with this server can then recheck that
version, without searching, for as long as it stays the active one.

### Write a citation

Each `vera.search_public_evidence` candidate has a `ref` and an `explorerUrl`. Check that the
candidate is the version you used, then copy both unchanged. Credit the upstream source separately, under its own citation
and licence terms. For a README or supplement:

````markdown
**Upstream source:** 10x Genomics. *Human Glioblastoma: Whole Transcriptome Analysis.* Space Ranger 1.2.0.
<https://www.10xgenomics.com/datasets/human-glioblastoma-whole-transcriptome-analysis-1-standard-1-2-0>

**Derivative used here:** [Cellxgene Visium Human Glioblastoma Whole (filtered_log1p expr v1)](https://veraanchor.com/datasets/4edd2d2d-6617-4ff7-aad9-b2e5cda6e581.sage.cellxgene.human_glioblastoma_whole.visium.filtered_log1p.expr.v1?network=mainnet),
listed in Vera Anchor Explorer on Hedera mainnet. The link opens the active version; this is the exact version cited:

```json
{
  "type": "dataset",
  "network": "mainnet",
  "datasetKey": "4edd2d2d-6617-4ff7-aad9-b2e5cda6e581.sage.cellxgene.human_glioblastoma_whole.visium.filtered_log1p.expr.v1",
  "datasetVersionId": "54202075-32b3-4032-8f3a-dcd70513c598"
}
```
````

If you can, also share that JSON as a file of its own. A recipient can then [recheck it](#recheck-from-a-script-or-ci) without
anyone retyping an identifier.

Never put a `resolutionHandle` in a citation. It expires after 300 seconds and works only in the server that issued it.

### Recheck a citation you received

Set up the server as in the [quick start](#quick-start-with-claude-code), then paste this prompt followed by the JSON from
the citation. To try it without a citation of your own, use the JSON in the example above:

```text
Use only the vera-evidence tools and the exact Dataset reference below. Do not search, change
the network or use another version.
1. Call vera.resolve_public_evidence with the reference unchanged.
2. If it returns a resolutionHandle, call vera.verify_public_evidence once with that handle and
   mode "publication_observation". Otherwise show the status and reason, and stop.
3. Show what Explorer claims and what the Mirror reported separately, then list uncheckedClaims.
```

The first call takes the JSON as it is. The second takes the new handle from your own resolve:

```json
{ "resolutionHandle": "<handle>", "mode": "publication_observation" }
```

When this example was checked on 29 December 2026, Explorer named Hedera message `39081@0.0.10740907` for this version and
the Mirror returned a message there. A newer version may have become active since.

| If you get | Do this |
|---|---|
| `not_found` | No active Dataset has this key on this network. Compare the key and network with the original citation, character by character, before concluding anything about the Dataset: one mistyped character gives this answer. Do not search for a replacement |
| `stale_reference` | The reference as supplied does not currently resolve as the active version. Compare all four fields with the citation, the network included. If they match, the cited version may have been superseded, or the citation itself may name the wrong version, key or network. The result does not say which, and this release cannot recheck a version that is not active. That does not make the cited version invalid. Ask whoever cited it. Do not swap in another version or network: the `select_again` remedy leads to a different version, not to the cited one |
| `handle_expired` | Resolve the same reference again |
| Mirror `unavailable` | The Mirror gave no usable answer; the reason code says why. Try again later |
| Mirror `conflict` | The Mirror's answer contradicts the locator or reports a failed transaction. Ask whoever cited it |

**What stays unchecked.** The upstream attribution comes from the Explorer record; neither call returns or checks it.
Explorer names the message and the Mirror reports what is at that position, but nothing independently ties the message to
the Dataset or the transaction to the message. Contents, ownership, consensus authenticity and scientific validity are not
checked either. This server reads no Dataset files: checking a copy you hold needs separately authorized evidence and a
separate verification.

### Recheck from a script or CI

[`recheck-citation.mjs`](https://github.com/VeraAnchor/vera-anchor-discovery-agent/blob/main/packages/evidence-mcp/examples/recheck-citation.mjs)
is an example script that reads the reference from a file, so that no person or model has to copy an identifier. It starts
this server, resolves exactly that reference, observes its publication once and stops the server. It never searches, retries
or tries another version or network. It is not part of the npm package.

**You need** Node.js 24 and the [controlled installation](#controlled-installation); the `claude mcp add` line is not
needed. Copy the script and
[`evidence-reference.json`](https://github.com/VeraAnchor/vera-anchor-discovery-agent/blob/main/packages/evidence-mcp/examples/evidence-reference.json),
the example citation above as a file, into the `vera-evidence` directory, then run there:

```sh
node recheck-citation.mjs node_modules/@veraanchor/evidence-mcp/dist/cli.js evidence-reference.json
```

To check another citation, save its JSON unchanged and name that file instead. The file holds the four fields and nothing
else, in at most 8 KiB, and is not a symbolic link.

stdout is one JSON line: `result`, the `reference` as read, the server's own answers under `resolve` and `observe` (without
the handle), and `error` when the check itself failed. stderr is for people.

| Exit code | `result` | It means |
|---|---|---|
| 0 | `observed` | Explorer lists this exact version as active, and the Mirror returned a message at the position it names. **Not that the Dataset is verified or approved, or that consensus was authenticated** |
| 2 | `not_confirmed` | A source answered, but not with that. `resolve.outcome` or `observe.outcome.mirror` says how: `not_found`, `stale_reference`, `incomplete`, `denied` or `conflict`. See the table above |
| 64 | `invalid_reference` | The arguments, the file or a field is wrong; `error` names which. No server was started |
| 70 | `not_established` | No usable answer, so nothing is known either way. Either an answer says so, such as a `transport` failure or a Mirror `unavailable`, or `error` names what failed, such as `server_ended` or `time_limit` |

- **Only the active version resolves.** A citation that gives 0 today can give 2 once a newer version is active, with nothing
  wrong. Run this at a release or on a schedule and have a person read a 2; do not make it a required check on every change.
- **A valid reference can still be the wrong one.** A complete reference to another real Dataset resolves and gives 0. Nothing
  in the reference, Explorer or the Mirror shows which Dataset was meant. Compare it with a copy you obtained separately.
- **What stays unchecked** is what the previous section lists. `uncheckedClaims` in the output repeats it.

### Check files you received against their citation

Someone sends you a folder of files, its `bundle.json` and a citation. The files can be a genuine release and the citation can
name a genuine publication, and the two can still be different releases of the same Dataset. Checking each on its own does not
show that.

[`recheck-delivery.mjs`](https://github.com/VeraAnchor/vera-anchor-discovery-agent/blob/main/packages/evidence-mcp/examples/recheck-delivery.mjs)
is an example script that checks them together, against what **you** expect:

| Check | Compared with | Where |
|---|---|---|
| `citation`: all four fields are the same | Your copy of the citation | Locally |
| `policy`: the files match the bundle, and the bundle is the release you expect | Your release record | Locally |
| `inventory`: the folder holds exactly the expected files | Your release record | Locally |
| `publication`: the cited version is active, and the Mirror returned a message where Explorer says | Your copy of the citation | Explorer and Mirror |
| `fingerprint`: Explorer's Dataset fingerprint is the one recomputed from your files | The files that passed | Locally |

The first three concern your copy and the fourth concerns the public record. Only the last connects the two. The public
lookup happens only if the first three pass. It sends the citation's identifiers and the publication's position, never a
file, a file name or a digest of your files.

**1. Get your expectations from somewhere other than the delivery.** You need two files of your own, about the same release:

- **`mine/citation.json`**: the four-field reference, from the published paper, your catalogue or an earlier approval.
- **`mine/release.json`**: the Dataset key, the expected `bundle_digest`, the list of files and your policy. The verifier's guide
  [describes each field](https://github.com/VeraAnchor/vera-anchor-verifier/blob/v0.5.4/docs/dataset-recipient.md#what-you-must-already-hold),
  and its package has a complete example in `examples/dataset-recipient/trusted/`.

Ask the publisher for the digest, the file list and the citation of that release over a channel you already trust, such as a
signed notice, a contract annex or a call. Keep both files where the sender cannot write. **Do not copy them from the delivery:
a delivery that supplies its own expectations always passes.** The script refuses the obvious cases, such as one file given
as both, but it cannot tell where a file's contents came from. Without a source of your own, it cannot tell you
whether this is the delivery you were meant to get.

**Which network.** `mine/citation.json` always names one, and the received citation must name the same. In `mine/release.json`
the network (`hedera_network`) is optional, and the verifier's example leaves it out:

- **Without it**, your two files are checked against each other only for the same Dataset key. The network then rests on your
  citation alone.
- **With it**, it must also equal the network in your citation. If not, the result is `expectations_disagree` and nothing is
  looked up. Set it in both `intent.subject` and `policy.subject`, because the policy does not pass with it in only one.

Either way this compares your own two files. It does not show which network the delivered files or bundle belong to. All four citation
fields, the Dataset key, the `bundle_digest`, the list of files and the network, if you set it, must come from your trusted
source. The policy is your own decision.

**2. Install.** You need Node.js 24. In the `vera-evidence` directory of the [controlled installation](#controlled-installation), add the verifier:

```sh
npm install --save-exact --ignore-scripts @veraanchor/verifier@0.5.4
```

Copy `recheck-delivery.mjs` and
[`recheck-citation.mjs`](https://github.com/VeraAnchor/vera-anchor-discovery-agent/blob/main/packages/evidence-mcp/examples/recheck-citation.mjs)
there, both from the same revision. Neither is part of the npm package.

**3. Run**, with your files in `mine/` and what you received in `received/`:

```sh
node recheck-delivery.mjs \
  --server node_modules/@veraanchor/evidence-mcp/dist/cli.js \
  --verifier node_modules/@veraanchor/verifier \
  --expected-citation mine/citation.json \
  --expected-release mine/release.json \
  --citation received/citation.json \
  --bundle received/bundle.json \
  --files received/files
```

Keep the received citation and bundle outside the `--files` folder, or list them in your inventory; otherwise they count as unexpected files.

**4. Read the result.** stdout is one JSON line with the overall `result`, the `reasons` against it, and each check from the
table separately. stderr says what to do about each reason. The report names delivered files relative to their folder; it
holds no file contents, absolute paths or handles.

| Exit code | `result` | It means | Do this |
|---|---|---|---|
| 0 | `corresponds` | Every check in the table succeeded | Use the checked bytes, as below |
| 2 | `not_established` | Nothing was shown to differ, but a required check has no usable answer: the citation is stale or not found, a source is unavailable or contradicts itself, or your policy needs evidence you did not supply | Do not treat it as a match. The local results still stand on their own. Try again, or ask the publisher |
| 3 | `mismatch` | Something was shown to differ: `citation_differs`, `release_differs`, `inventory_differs` or `fingerprint_differs` | Do not use the files as the cited release. Ask the sender about the part named |
| 64 | `invalid_input` | An argument or a file cannot be used, or your two files disagree with each other; `error` says which. Nothing was looked up | Correct it |
| 70 | `check_failed` | The check could not run, for example because a package is not where you said | Correct the setup |

Gate on exit code 0 alone. Any other code, a timeout or a killed process is not a match.

- **`citation_differs`** means that the sender cites something other than what you expect, even if both are real. Do not
  replace your citation with theirs to make it pass.
- **`fingerprint_differs`** means that the files are the release in your record, but Explorer lists other content for your citation.
  Your own two files may describe different releases.
- **A stale citation is not a bad one.** Only the active version can be looked up, so a delivery that gives 0 today can give 2
  once a newer version is active.

**5. Use the bytes that were checked.** The files on disk can change after the check. To work on exactly what passed, call
the script from your own, in the same process, and do not read the folder again:

```js
import { recheckDelivery } from "./recheck-delivery.mjs";

const { report, files } = await recheckDelivery({
  server: "node_modules/@veraanchor/evidence-mcp/dist/cli.js",
  verifier: "node_modules/@veraanchor/verifier",
  expectedCitation: "mine/citation.json",
  expectedRelease: "mine/release.json",
  citation: "received/citation.json",
  bundle: "received/bundle.json",
  files: "received/files",
});
if (files === null) throw new Error(report.result);
for (const [path, bytes] of files) console.log(path, bytes.length); // a Map of relative path to Uint8Array
```

**What a 0 does not show.** It says that these files, your expectations and Explorer's current record of the cited version agree.
It does not show who made or owns the Dataset, that its contents are scientifically valid, or that consensus was
authenticated. Explorer supplies both the fingerprint and the message's position, and nothing independently ties that message
to the Dataset or a transaction to the message. A version that is no longer active cannot be checked this way. Files are held in memory: at most
256 files of 64 MiB each and 1,024 folder entries. To check the files alone, without any lookup, use the
[verifier's own recipient check](https://github.com/VeraAnchor/vera-anchor-verifier/blob/v0.5.4/docs/dataset-recipient.md).

## What you need to know

**Network reads.** The server contacts exactly three public hosts, over HTTPS, with no credentials or cookies, and only
when a tool call asks for it: `explorer.veraanchor.com` (search and resolve), and `testnet.mirrornode.hedera.com` or
`mainnet-public.mirrornode.hedera.com` (observation). A request carries the search text, the Dataset key or the
publication locator being read, and fixed headers; nothing else. The server collects no telemetry and writes nothing to disk. `vera.get_capabilities` and
`vera.build_verification_report` never use the network.

**You always name the network.** Every search and resolve takes `"network": "testnet"` or `"network": "mainnet"`. There
is no default, and one network is never tried in place of the other.

**Resolution handles expire.** A `resolutionHandle` is an opaque reference to one resolution held in the memory of the
running server. It lasts 300 seconds, works only in the server process that issued it, and is gone when the server
stops. An expired or unknown handle answers `handle_expired`: resolve again. An observation uses the resolution as it
was taken and does not read Explorer again.

**Limits.** A query is 1 to 128 UTF-16 code units after surrounding whitespace is removed (the input schema itself
admits 512). Search returns at most 20 candidates. Each call has a ten-second budget. The server never retries; after
`rate_limited`, wait at least 60 seconds.

**What a result means**

| Result | It means | It does not mean |
|---|---|---|
| `search_results` | Explorer lists these candidates | They are genuine, complete or ranked |
| `publication_resolution` | Explorer reports this active version and its Hedera locator | Anyone checked the ledger, the contents or the owner |
| `publication_observation`, Mirror `resolved` | The Mirror returned one message at that topic and sequence number, with this digest, length and time | The message is about the Dataset, or the Dataset is verified |
| Mirror `unavailable` or `conflict` | A completed observation with that answer | A server error |
| `stale_reference` | The supplied reference does not currently resolve as the active version. It may have been superseded, or its version ID, key or network may be wrong | The cited version was invalid, or the active version can stand in for it |
| `report_unavailable` | Reports are not built in this release | The Dataset failed a check |

Every observation lists its own `checkedClaims`, `uncheckedClaims` and `limitations`. Explorer data is Explorer's
claim. The Mirror is identified by its TLS name only, and consensus is not authenticated. Only the active version of a
Dataset can be resolved.

**Reports are unsupported.** `vera.build_verification_report` validates its input, returns `unsupported` /
`report_unavailable` and makes no request. An observation is not a substitute for a report.

## Compatibility

| | State |
|---|---|
| Claude Code on Linux and on WSL2 (host and server on the same side) | Tested: all five tools, both networks. With the published 0.1.0, the [recheck workflow](#recheck-a-citation-you-received) was completed for an exact mainnet citation in two tool calls |
| VS Code Copilot | Not qualified: no successful tool call has been shown. VS Code itself started the server, found the five tools and warned about their dotted names. In Copilot's own runtime the server refused to start, with exit code 2 and `environment_refused`; which variable caused it was not established. The name warnings are not known to be related |
| Other MCP hosts | Not tested |
| macOS, Windows without WSL | Not tested |
| Node.js | 24 only. The server refuses to start on any other major version |

These host tests used 0.1.0. Release 0.1.1 changed package metadata, documentation and the version the server reports.
Release 0.1.2 adds guidance on selecting, citing and stopping to the descriptions of the search, resolve and verify tools, and
moves from `@veraanchor/verifier` 0.5.1 to 0.5.3, which answers `MIRROR_RESPONSE_INVALID` to more Mirror replies that are malformed
or contradict themselves. Tool names, inputs, result fields and network requests are those of 0.1.0.

The interface is identified by `va.evidence-mcp.result.v2` and `va.evidence-mcp.capabilities.v5`. A `0.x` release may
change it; a change to the wire contract comes with a new contract identifier.

## Troubleshooting

| Symptom | Cause |
|---|---|
| The host reports exit code 127, or cannot start the server | `node` or `npx` is not on the `PATH` the host uses. Use the controlled installation with absolute paths |
| Exit code 2, stderr `node_unsupported` | The Node major version is not 24 |
| Exit code 2, stderr `environment_refused` | One of `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `NODE_USE_ENV_PROXY` or `SSLKEYLOGFILE` is set. The server refuses to run with any of them, whatever its value |
| Exit code 2, stderr `arguments_unsupported` | The server takes no arguments |
| The first start times out | The package was still downloading. Run step 1 of the quick start, then start again |
| Reads fail with `transport` outcomes behind a corporate proxy | The server uses Node's bundled roots and no proxy, so it cannot read through an inspecting or mandatory proxy |
| `handle_expired` | More than 300 seconds passed, or the server restarted. Resolve again |

To remove the server: `claude mcp remove vera-evidence`.

---

# Reference

The rest of this document describes the server's behaviour and internals in detail.

## Starting and stopping

An MCP host starts the server itself. Started by hand in a terminal, the server prints nothing and waits for JSON-RPC
lines on stdin.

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
  a ten-second budget from intake, cancellation, and a closed deterministic projection of every outcome. `core.close()`
  releases what a core holds for its session, its resolution handles; the server calls it when the connection ends. A core
  made with `createCore` has no publication observation and holds nothing.
- Stream-independent frame guards: `createInboundGuard`, `createInFlight`, `encodeOutbound`, `fitToolResponse` and
  `rpcErrorMessage`.
- An internal stdio transport (`src/stdio.ts`, not exported): bounded line framing over injected byte streams, the
  frame guards, bounded output with backpressure and a stall cutoff. See "Stdio transport" below.
- An internal MCP SDK adapter (`src/sdkServer.ts`, not exported): the core served through
  `@modelcontextprotocol/server` over that transport. See "MCP SDK adapter" below.
- An internal Explorer transport (`src/transportNode.ts` and `src/address.ts`, not exported): one bounded HTTPS GET to the
  fixed Explorer origin. See "Explorer transport" below.
- An internal Mirror transport and observer (`src/mirrorTransport.ts` and `src/mirrorObserver.ts`, not exported): the published
  verifier's message check over bounded reads. The server uses them for publication observation only. See "Mirror transport and
  observer" below.
- Resolution handles and publication observation (`src/handles.ts`, not exported, and a second result contract): **on for both
  networks in the server**. See "Resolution handles and publication observation" below.
- The executable `vera-evidence-mcp`: `src/cli.ts` (process, start-up checks and Node's network modules),
  `src/lifecycle.ts` (signals, exit codes, shutdown grace) and `src/serve.ts` (production composition). None is exported.

The core takes the Evidence Client, its two parsers, the build identity and the scheduler through structural interfaces.
Only `src/serve.ts`, `src/transportNode.ts` and the two Mirror modules import the client. Importing the entry starts nothing: no
timer, I/O or output, and no server.

There are three runtime dependencies, all pinned exactly: `@veraanchor/evidence-client` 0.1.0, which has none of its own,
`@veraanchor/verifier` 0.5.3, and `@modelcontextprotocol/server` 2.6.0. The verifier brings `@noble/hashes` 2.5.1, which it
does not load on Node. Only `src/mirrorObserver.ts` imports the verifier; the server loads it at start-up, and the package
entry does not. The SDK brings `@modelcontextprotocol/core` 2.6.0, `zod` and `@opentelemetry/api`. The SDK names the last two
by range; the package's `npm-shrinkwrap.json` holds them at 4.6.7 and 1.9.1, so an install of this package takes exactly these
seven packages, each by its registry integrity. npm applies a published shrinkwrap when the registry's metadata marks the
version as carrying one, as the public npm registry does; behind a mirror that leaves the mark out, those two packages float
within the SDK's ranges. Only `src/sdkServer.ts` and `src/serve.ts` import the SDK, and the entry loads
neither. The OpenTelemetry package is an API surface the SDK depends on: this package collects no telemetry, registers
no exporter and sends nothing anywhere. The client, the verifier, `@noble/hashes` and `zod` are MIT licensed; the two SDK
packages and `@opentelemetry/api` are Apache-2.0. None of them is redistributed inside this package: npm installs each from
the registry under its own licence.

`src/index.ts` is the whole supported surface. Other modules in `dist/` are internal and cannot be imported by path.

## What is not implemented

| Layer | State |
|---|---|
| Core (this package) | implemented, tested offline |
| Stdio transport (internal module) | implemented, tested offline and over real pipes |
| MCP SDK adapter (internal module) | implemented, tested offline against SDK 2.6.0, in process and over real pipes |
| Executable and process lifecycle | implemented, tested offline on Linux, from source and as an installed package |
| Node transport for Explorer reads (internal module) | implemented, tested offline with fakes and over real TLS on loopback. Search and resolve were each run against the public Explorer on both networks before they were enabled, never both enabled in one process |
| Mirror transport and observer (internal modules) | implemented, tested offline with synthetic replies and the published verifier. Run against the public Mirror of each network before observation was enabled: a message, a chunk window and a transaction read, for one Dataset version each |
| Resolution handles and publication observation | implemented, on for both networks. Tested offline through the real client, core, observer and verifier with synthetic replies, and run once per network against the public Explorer and Mirror before it was enabled, never both networks in one process |
| Dataset verification and verification reports | unsupported. No report builder exists |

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

## Mirror transport and observer (internal)

`createMirrorObserver({ net, scheduler, onRetryAfter, mayRead })` fills the Evidence Client's publication-observation slot:
`observe({ ref, publication }, signal)`. It has the published verifier read one Hedera message and returns the verifier's own
status and code. `src/serve.ts` wires it into the server's core, and the one way to it is a resolution handle given to
`vera.verify_public_evidence`.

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
- **Malformed replies:** a sequence, chunk or group number with a fraction, a transaction ID that is not text, and copies of a
  chunk that disagree on its group or total are withheld from the verifier, which also refuses them itself. It alone refuses
  numbers written as text in anything but plain digits, and copies of the named message with different consensus times. The
  answer is `MIRROR_RESPONSE_INVALID`.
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
| Publication observation | enabled | enabled |
| Verification reports | unsupported | unsupported |

- **Search:** one request, to the network the caller names. No network is assumed, and none is tried in place of another.
- **Resolve:** one request, for the exact network, Dataset key and version UUID the caller names. Explorer serves only the
  active version, so an earlier one cannot be resolved. No other network, version or publication is used in its place.

  | Explorer reports | Outcome |
  |---|---|
  | The named version, active and enabled, with its own publication | `publication_resolution`, always `not_independently_checked` |
  | A disabled Dataset, or one that is not public | `denied` / `public_scope_denied` |
  | Another active version | `stale_reference` / `active_version_changed`. The active version is not named. Despite the reason code, this does not show that the supplied version was ever active: check the reference, the network included |
  | The named version, but no usable publication of its own | `incomplete`, with the reason |
  | No `is_disabled` value | `unavailable` / `enabled_state_unavailable`. The value is never assumed |

  A refusal carries no publication facts and no other identity.
- **Tested how:** successful resolution was observed on the public Explorer on both networks. The disabled and superseded
  cases were tested offline with synthetic replies only, because no such public Dataset was available.
- **Flags:** constants in the source; no argument, variable or file changes them. `capabilitiesVersion` changes with them
  and is now `va.evidence-mcp.capabilities.v5`.
- **Operations:** search and resolve are qualified separately on each network, and a call for one that is off sends
  nothing. `vera.get_capabilities` states each one under `client.networks.<network>.operations`. A tool's `state` there is
  `available` once its operation is qualified on at least one network. The server does not start if the client and the
  gate disagree on any of the four.
- **Publication observation:** `vera.verify_public_evidence` with a resolution handle, see the next section. It is stated under
  `observation.networks` in the capabilities.
- **Reports:** unsupported. `vera.build_verification_report` validates the reference, then returns `report_unavailable` and
  asks no network. Publication observation was enabled without a report by an explicit decision for that operation alone.

## Resolution handles and publication observation

On for both networks in the server. The flag is the constant `OBSERVATION` in `src/tools.ts`; no argument, variable or file
changes it. `src/serve.ts` passes it to the core together with the observer. A core that is given neither, such as one made
with the package's `createCore`, serves the first contract below, and its verify tool is unsupported.

**The workflow.** Search, then resolve one exact version, then observe its publication:

1. `vera.resolve_public_evidence` returns its usual `publication_resolution` and, beside it, a `resolutionHandle`.
2. `vera.verify_public_evidence` takes `{ "resolutionHandle": "<handle>", "mode": "publication_observation" }` and reads
   the one Hedera message that resolution named, from the Mirror, through the published verifier.
3. The result is a `publication_observation`: what Explorer asserted and what the Mirror reported, as two blocks.

There is no sixth tool, and the caller never supplies a message ID, topic, sequence number or transaction.

**The contract.** A second, separately versioned contract; the first is untouched.

| | A core without observation | The server |
|---|---|---|
| `schemaVersion` of every result | `va.evidence-mcp.result.v1` | `va.evidence-mcp.result.v2` |
| `capabilitiesVersion` | `va.evidence-mcp.capabilities.v4` | `va.evidence-mcp.capabilities.v5`, with an `observation` block: mode, verifier release, networks, handle and Mirror limits |
| Resolve outcome `publication_resolution` | `kind`, `observation` | also `resolutionHandle`: 43 base64url characters, or `null` |
| Verify input | a Dataset reference | `resolutionHandle` and `mode` only. Any other member is `unknown_field` |
| Verify outcomes | `unsupported` | `publication_observation`; `handle` / `handle_expired`; `observer` / `stopped`; `transport` / `deadline_exceeded`; `invalid_input`; `server` |
| Remedies | as before | also `resolve_again`, for `handle_expired` |
| Verify tool state | `unsupported` | `available` |

Search and report are the same under both but for the version they carry.

**A handle** is an opaque name for one resolution that this running server validated. It is 32 bytes from the platform's
secure random source and carries nothing: no key, version, network or time can be read from it.

- **What it names:** a frozen copy of exactly these values of the resolution: network, Dataset key, version UUID, Dataset ID,
  version number, fingerprint, manifest hash, the version's own publication locator with its transaction ID, the time this
  server received Explorer's reply, and the contract, mode and verifier release it was taken under. No title, no upstream
  reply, no object a caller holds.
- **When one is issued:** only with a `publication_resolution`, so only for a public, enabled, exact active version that
  has a publication locator of its own, on a network where observation is enabled. Otherwise `resolutionHandle` is `null`,
  or the outcome is not a resolution and has no such member.
- **Lifetime:** 300,000 ms from issuance on the monotonic clock. Using it does not extend it. Time that runs back restores
  nothing. It ends with the process and with the connection.
- **Bounds:** at most 256 handles and 16,777,216 bytes in one server. Each is charged 512 bytes plus two for every character
  of the handle and of the snapshot's JSON text. When a bound is reached the oldest handles that no observation is using are
  dropped. A snapshot that a running observation still holds stays charged until it stops. If no room can be made, the
  resolution is returned with `null`.
- **Scope:** the server that issued it, and nothing else. Nothing is written to disk or shared. A handle grants nothing:
  it replaces no check and is no proof that anything was resolved.
- **Gone is gone, for one reason only:** an unknown, expired, dropped, closed or foreign handle of the right form all give
  the same `handle_expired`, with no network and no other detail. Resolve again. Text of another form is `handle_invalid`.

**An observation** uses the snapshot and nothing else. Explorer is not read again, so a version or publication that
changed after the resolution changes nothing, and is not noticed. Each call reads the Mirror afresh, takes a permit and a
rate-limit token like any read, a miss included, and shares the ten-second budget and the 429 cooldown with Explorer
reads. A handle that expires while its observation is being read gives `handle_expired`, not the result.

- `explorer`: Explorer's assertion as it was resolved, always `not_independently_checked`, with `receivedAt`.
- `mirror`: the verifier's own `status` and `reasonCode`, its `receivedAt`, and when `resolved` the message's network,
  topic, sequence number, consensus timestamp, SHA3-512 digest and byte length. Never the message. A transaction is
  reported only if the resolution named one, as a separate fact.
- `checkedClaims`, `uncheckedClaims`, `limitations`: the Evidence Client's own lists.

An `unavailable` or `conflict` answer from the Mirror is still a completed observation and not an error. `observer` /
`stopped` is this server's own decision (`scope_invalid`, `egress_denied`, `operation_limit`, `verifier_failed`,
`inconsistent_result`) and never the Mirror's word.

**What it does not say.** That the message is about the Dataset. That the transaction belongs to the message. That the
fingerprint or manifest hash is right: the message digest is compared with neither. That the Dataset, its files or its
owner were verified. There is no verdict, score or policy decision.

**Known limits.**

- The two `receivedAt` values exist only under the v2 contract. v1 results carry no receipt time.
- The nested `client` capabilities are the client's own and still report `observe` as not implemented; the `observation`
  block is this server's statement.
- A handle whose reply the transport dropped after the core had fixed it (the request was cancelled while its reply was
  queued, or the reply was replaced as too large) stays in the store, known to nobody, until it expires or is dropped.
- With the rate limit of this server the entry bound cannot be reached inside one handle lifetime. The bounds are tested
  on the store directly.

**Tested how.** Before it was enabled, one resolution and one observation were run on each network against the public Explorer
and Mirror, one network per process. Both resolved, each with a message, a chunk window and a transaction read. A Mirror 404,
a conflict, a 429, a failed transaction, a locator that names a later chunk and the expiry of a handle were tested offline with
synthetic replies only. Of MCP hosts, only Claude Code has completed tool calls in our tests; see "Compatibility" above.

## Assurance limits

Search results are unchecked discovery candidates. Resolution restates what Explorer reports about one exact Dataset
version. Neither is verification, and no output says so. Explorer data is Explorer's claim. A publication observation
adds what the Mirror reports about one message and is not verification either: the Mirror is not authenticated beyond its
TLS name, and nothing ties the message to the Dataset or the transaction to the message.

## Develop

For a source checkout only; none of this ships in the package. Requires Node 24 and the locked development dependencies.
From the workspace root:

- `npm run test -w @veraanchor/evidence-mcp`: runs the TypeScript tests directly in Node.
- `npm run typecheck -w @veraanchor/evidence-mcp`: checks `src/` without host declarations, `cli.ts` excepted, then all of
  `src/` and `test/` with the Node declarations. Tests and typecheck read the client's source and need no build of it.
- `npm run build -w @veraanchor/evidence-mcp`: writes JavaScript and declarations for `src/` to `dist/`. It needs the
  client's own `dist/`, so build `@veraanchor/evidence-client` first.

All three need the locked `@veraanchor/verifier` installed.

**Build before you pack.** `dist/` is ignored by Git and nothing builds it automatically: there are no install, prepare or
pack hooks. `npm pack` without a build produces a tarball with no code. The build does not remove old files, so delete
`dist/` first when a source file was renamed or removed. The compiler writes `dist/cli.js` without the executable bit and
`npm pack` records the mode it finds: run `chmod 755 dist/cli.js` after the build and before packing a release. npm makes
the bin executable on install either way.

The published `npm-shrinkwrap.json` is generated from the manifest alone, outside the workspace, and lists the runtime
packages only. The workspace's own installs follow the root lockfile and do not read it. It must be regenerated whenever a
dependency pin changes; a test compares it with the manifest.

`server.json` describes this package for the official MCP Registry and is not packed. Its name must equal `mcpName` in
`package.json`, and both of its versions must equal the package version; a test compares them.

TypeScript consumers need the `DOM` library or Node declarations for `AbortSignal`.

## License

MIT. See `LICENSE`.
