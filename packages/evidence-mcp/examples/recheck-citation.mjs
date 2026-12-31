// Recheck one exact Dataset citation from a JSON file, through an installed @veraanchor/evidence-mcp server. Node 24.
//
//   node recheck-citation.mjs <path to the server's dist/cli.js> <reference.json>
//
// One resolve of exactly the cited reference, then at most one observation of its publication. No search, no retry, no
// other version or network. stdout is one JSON line; stderr is for people. An observation is not verification.
//
//   0   observed           the exact version resolved and the Mirror returned a message at its position
//   2   not_confirmed      a source answered, but not with that
//   64  invalid_reference  wrong arguments, file or reference; no server was started
//   70  not_established    no usable answer, so nothing is known either way
import { spawn } from "node:child_process";
import { constants, realpathSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const EXIT = { observed: 0, not_confirmed: 2, invalid_reference: 64, not_established: 70 };
const CONTRACT = "va.evidence-mcp.result.v2";
const PROTOCOL = "2025-11-25";
const RESOLVE = "vera.resolve_public_evidence";
const OBSERVE = "vera.verify_public_evidence";
const RESULTS = ["publication_resolution", "publication_observation"];
const REFERENCE_BYTES = 8192;
const OUTPUT_BYTES = 2 * 1024 * 1024;
const TIME_LIMIT_MS = 30000;
const EXIT_GRACE_MS = 3000;

// What to tell a person about the answers that are easy to misread.
const HINTS = {
  not_found: "No active Dataset has this key on this network. Compare the key and network with the citation, character by character, before concluding anything about the Dataset.",
  stale_reference: "This reference does not currently resolve as the active version. Compare all four fields with the citation; if they match, the version may have been superseded. That does not make it invalid.",
};

// A failure of this check itself, by fixed code. Never carries input, a path or a server's text.
export class Stop extends Error {
  constructor(result, code, field = null) {
    super(code);
    this.result = result;
    this.error = { code, field };
  }
}
const invalid = (code, field) => new Stop("invalid_reference", code, field);
const failed = (code) => new Stop("not_established", code);

// The Evidence Client the server itself uses, for its strict JSON decoder and reference rules.
export async function loadInstallation(serverPath) {
  try {
    const server = realpathSync(serverPath);
    const manifest = findPackageJSON("@veraanchor/evidence-client", pathToFileURL(server));
    const entry = JSON.parse(await readFile(manifest, "utf8")).exports["."].import;
    return { server, client: await import(pathToFileURL(resolve(dirname(manifest), entry)).href) };
  } catch {
    throw failed("server_not_installed");
  }
}

// One bounded, strict JSON value from a regular file that is not a symbolic link, or a refusal.
export async function readJson(path, client, maxBytes) {
  let bytes;
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!(await file.stat()).isFile()) throw invalid("file_not_regular");
    const { bytesRead, buffer } = await file.read(Buffer.alloc(maxBytes + 1), 0, maxBytes + 1, 0);
    bytes = buffer.subarray(0, bytesRead);
  } catch (e) {
    if (e instanceof Stop) throw e;
    throw invalid(e?.code === "ELOOP" ? "file_not_regular" : "file_unreadable");
  } finally {
    await file?.close();
  }
  if (bytes.length > maxBytes) throw invalid("file_too_large");
  const json = client.decodeStrictJson(bytes);
  if (!json.ok) throw invalid(json.failure);
  return json.value;
}

// The four fields exactly as written, or a refusal. Nothing is trimmed, repaired or filled in.
export async function readReference(path, client) {
  const reference = client.parseDatasetRef(await readJson(path, client, REFERENCE_BYTES));
  if (!reference.ok) throw invalid(reference.error.code, reference.error.field);
  return reference.value;
}

async function* lines(stream) {
  let rest = Buffer.alloc(0);
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > OUTPUT_BYTES) throw failed("server_output_too_large");
    rest = Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(10); end >= 0; end = rest.indexOf(10)) {
      yield rest.subarray(0, end);
      rest = rest.subarray(end + 1);
    }
  }
}

// Runs `work` against one server process, which has ended when this returns or throws.
async function withServer(server, client, limitMs, work) {
  // No shell, and an empty environment: nothing set here can change how the server connects.
  const child = spawn(process.execPath, [server], { env: {}, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const closed = new Promise((done) => { child.once("close", done); });
  let spawned = true;
  let expired = false;
  let stderr = "";
  child.on("error", () => { spawned = false; });
  child.stdin.on("error", () => {});
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr = (stderr + text).slice(0, 256); });
  const stop = () => { child.kill("SIGKILL"); child.stdout.destroy(); };
  const limit = setTimeout(() => { expired = true; stop(); }, limitMs);

  const replies = lines(child.stdout);
  let id = 0;
  const send = (message) => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); };
  const request = async (method, params) => {
    id += 1;
    send({ id, method, params });
    const { done, value } = await replies.next();
    if (done) throw failed(spawned ? "server_ended" : "server_not_started");
    const reply = client.decodeStrictJson(value);
    if (!reply.ok || reply.value?.jsonrpc !== "2.0" || reply.value.id !== id || typeof reply.value.result !== "object" || reply.value.result === null) {
      throw failed("reply_invalid");
    }
    // A reply has a result or an error, never both, and an error of any value counts.
    if (Object.hasOwn(reply.value, "error")) throw failed("reply_invalid");
    return reply.value.result;
  };
  const call = async (tool, args) => {
    const { structuredContent: envelope, isError = false } = await request("tools/call", { name: tool, arguments: args });
    if (envelope?.schemaVersion !== CONTRACT) throw failed("contract_unsupported");
    if (envelope.tool !== tool || typeof envelope.outcome?.kind !== "string") throw failed("reply_invalid");
    // The server flags refusals such as stale_reference as errors, and they keep their meaning. It never flags a result.
    if (isError !== false && RESULTS.includes(envelope.outcome.kind)) throw failed("reply_invalid");
    return envelope;
  };

  try {
    const hello = await request("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "recheck-citation", version: "1" } });
    if (hello.protocolVersion !== PROTOCOL) throw failed("contract_unsupported");
    send({ method: "notifications/initialized" });
    await work(call);
  } catch (e) {
    stop();
    if (expired) throw failed("time_limit");
    throw e instanceof Stop ? e : failed("server_ended");
  } finally {
    clearTimeout(limit);
    // End of input is how this server is told to stop. One that does not is killed.
    child.stdin.end();
    child.stdout.destroy();
    const grace = setTimeout(stop, EXIT_GRACE_MS);
    await closed;
    clearTimeout(grace);
    // The server's own fixed words, such as environment_refused. Any other text is not repeated.
    for (const word of stderr.split("\n")) if (/^[a-z_]{1,64}$/.test(word)) console.error(`server: ${word}`);
  }
}

// Which answers count as "a source answered, but not with that". Whatever is not named here is not_established.
const refused = (o) => (
  (o.kind === "client" && (o.status === "stale_reference" || o.status === "incomplete" || o.reasonCode === "public_scope_denied"))
  || (o.kind === "source" && (o.status === "not_found" || o.status === "conflict"))
);

// Whether an observation is whole and of the publication that was resolved. The client's own snapshot rules decide its
// shape and that Explorer and Mirror name one message; the server builds its answer with the same rules.
function observesResolved(client, ref, publication, { explorer, mirror }) {
  const side = (from, observation) => ({ source: from?.source, status: from?.status, reasonCode: from?.reasonCode, observation });
  return isDeepStrictEqual(explorer?.observation?.publication, publication) && client.createPublicationObservationSnapshot({
    ref, explorer: side(explorer, { ref, ...explorer?.observation }), mirror: side(mirror, mirror.observation),
  }).ok;
}

export async function recheckCitation(serverPath, referencePath, limitMs = TIME_LIMIT_MS) {
  const report = { result: "not_established", reference: null, resolve: null, observe: null, error: null };
  try {
    const { server, client } = await loadInstallation(serverPath);
    const reference = await readReference(referencePath, client);
    report.reference = reference;
    const isCited = (value) => {
      const seen = client.parseDatasetRef(value);
      return seen.ok && client.sameDatasetRef(seen.value, reference);
    };
    await withServer(server, client, limitMs, async (call) => {
      const resolved = await call(RESOLVE, reference);
      // The handle works in this one server process only, so it is used here and kept out of the report.
      const { resolutionHandle, ...outcome } = resolved.outcome;
      const resolves = outcome.kind === "publication_resolution";
      if (resolves && !isCited(outcome.observation?.ref)) throw failed("reference_mismatch");
      report.resolve = { ...resolved, outcome };
      if (!resolves) {
        if (refused(outcome)) report.result = "not_confirmed";
        return;
      }
      if (typeof resolutionHandle !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(resolutionHandle)) throw failed("handle_unavailable");

      const observed = await call(OBSERVE, { resolutionHandle, mode: "publication_observation" });
      const observes = observed.outcome.kind === "publication_observation";
      if (observes && !isCited(observed.outcome.ref)) throw failed("reference_mismatch");
      report.observe = observed;
      if (!observes) return;
      const mirror = observed.outcome.mirror;
      if (mirror?.status === "conflict" || mirror?.status === "invalid") report.result = "not_confirmed";
      if (mirror?.status === "resolved") {
        if (!observesResolved(client, reference, outcome.observation.publication, observed.outcome)) throw failed("reply_invalid");
        report.result = "observed";
      }
    });
  } catch (e) {
    const stop = e instanceof Stop ? e : failed("unexpected");
    report.result = stop.result;
    report.error = stop.error;
  }
  return report;
}

async function main(args) {
  const report = args.length === 2 ? await recheckCitation(resolve(args[0]), resolve(args[1])) : {
    result: "invalid_reference", reference: null, resolve: null, observe: null, error: { code: "usage", field: null },
  };
  if (report.error?.code === "usage") console.error("usage: node recheck-citation.mjs <path to the server's dist/cli.js> <reference.json>");
  const status = report.resolve?.outcome.status;
  console.error(`${report.result}${report.error ? `: ${report.error.code}${report.error.field ? ` (${report.error.field})` : ""}` : ""}`);
  if (Object.hasOwn(HINTS, status ?? "")) console.error(HINTS[status]);
  console.log(JSON.stringify(report));
  process.exitCode = EXIT[report.result];
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
