// Check that a Dataset delivery, the citation that came with it and Explorer's record of the cited version all fit what you
// independently expect. Node 24. Keep recheck-citation.mjs in the same folder.
//
//   node recheck-delivery.mjs --server <evidence-mcp dist/cli.js> --verifier <@veraanchor/verifier folder>
//     --expected-citation <yours.json> --expected-release <yours.json>
//     --citation <received.json> --bundle <received.json> --files <received folder>
//
// Everything local is checked first. Only if it all passes is the expected citation looked up, once. No file, file name or
// path is sent anywhere. stdout is one JSON line; stderr is for people.
//
//   0   corresponds      every check below succeeded
//   2   not_established  nothing was shown to differ, but a required check has no usable answer
//   3   mismatch         something was shown to differ from what you expect
//   64  invalid_input    an argument or input cannot be used; nothing was looked up
//   70  check_failed     the check itself could not run
//
// Any other exit code, such as Node's own 1, means that the check did not finish.
import { realpathSync } from "node:fs";
import { lstat, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { loadInstallation, readJson, readReference, recheckCitation, Stop } from "./recheck-citation.mjs";

const EXIT = { corresponds: 0, not_established: 2, mismatch: 3, invalid_input: 64, check_failed: 70 };
const JSON_BYTES = 2 * 1024 * 1024;
const FIELDS = ["type", "network", "datasetKey", "datasetVersionId"];
// What both fingerprints are: the verifier recomputes this, and Explorer reports it as datasetFingerprint. It is not the
// bundle digest, the manifest hash or the digest of the Mirror's message.
const FINGERPRINT = { contract: "hf-contract-v1", material: "json", domain: "va:dataset:fingerprint:v1" };

const OPTIONS = {
  server: "server", verifier: "verifier", expectedCitation: "expected-citation", expectedRelease: "expected-release",
  citation: "citation", bundle: "bundle", files: "files",
};
const USAGE = `usage: node recheck-delivery.mjs ${Object.values(OPTIONS).map((name) => `--${name} <path>`).join(" ")}`;

// Every reason that can stop a success, whether it shows a difference, and what to do about it.
const REASONS = {
  citation_differs: [true, "The received citation is not the one you expect; citation.differs names the fields. Ask the sender which release was meant. Do not adopt the received one."],
  release_differs: [true, "The files or bundle are not the release you expect; see policy. Do not use the files."],
  inventory_differs: [true, "The folder is not exactly the files you expect; see inventory. Do not use the files."],
  fingerprint_differs: [true, "The files are the release you expect, but Explorer lists other content for the expected citation. Either the citation belongs to another release, or your two expectations do not describe the same one. Ask the publisher."],
  release_unresolved: [false, "Your policy requires something that these inputs cannot show; see policy."],
  inventory_unresolved: [false, "The folder has too many entries to list completely."],
  publication_not_confirmed: [false, "The expected version could not be confirmed as public now; see publication. It may have been superseded, which does not make it or the files invalid."],
  publication_not_established: [false, "Explorer or the Mirror gave no usable answer; see publication. Try again later."],
  fingerprint_not_comparable: [false, "Explorer's fingerprint was missing, malformed or inconsistent, so nothing was compared."],
};

// Input refused, or the check could not run. Codes are fixed; `detail` is only ever the verifier's own fixed text.
class Refusal extends Error {
  constructor(result, code, input = null, field = null, detail = null) {
    super(code);
    this.result = result;
    this.error = { code, input, field, detail };
  }
}
const invalid = (...error) => new Refusal("invalid_input", ...error);
const failed = (...error) => new Refusal("check_failed", ...error);

// Names the input that a shared reader refused.
async function reading(input, work) {
  try {
    return await work;
  } catch (e) {
    throw e instanceof Stop ? invalid(e.error.code, OPTIONS[input], e.error.field) : e;
  }
}

// Expectations and software must not come out of the delivery. This catches only the plain mistakes: a file inside the
// received folder, or one file given as both sides. Where a file's contents came from, no program can tell.
async function requireSeparate(paths) {
  const real = (input) => {
    try {
      return realpathSync(paths[input]);
    } catch {
      throw invalid("path_unreadable", OPTIONS[input]);
    }
  };
  const folder = real("files");
  if (!(await lstat(paths.files)).isDirectory()) throw invalid("not_a_folder", OPTIONS.files);
  for (const input of ["server", "verifier", "expectedCitation", "expectedRelease"]) {
    const from = relative(folder, real(input));
    if (from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from)) throw invalid("inside_the_delivery", OPTIONS[input]);
  }
  for (const [yours, received] of [["expectedCitation", "citation"], ["expectedRelease", "bundle"]]) {
    const [a, b] = await Promise.all([real(yours), real(received)].map((path) => stat(path, { bigint: true })));
    if (a.dev === b.dev && a.ino === b.ino) throw invalid("same_file_as_received", OPTIONS[yours]);
  }
}

// The verifier's public entry, and the recipient check that its package ships as an example. That file is not a package
// export, so it is loaded from the folder you name rather than looked up.
async function loadVerifier(folder) {
  try {
    const root = realpathSync(folder);
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const load = (path) => import(pathToFileURL(resolve(root, path)).href);
    const sdk = await load(manifest.exports["."].import);
    const recipient = await load("examples/dataset-recipient.mjs");
    const usable = manifest.name === "@veraanchor/verifier"
      && [sdk.verifyDatasetV1Bundle, sdk.verifyDatasetWithPolicyV1, recipient.receiveDataset].every((f) => typeof f === "function");
    if (usable) return { sdk, recipient };
  } catch { /* the same refusal */ }
  throw failed("verifier_not_installed", OPTIONS.verifier);
}

// Your two expectations have to be about one Dataset, on one network, before anything is compared with them.
function requireAgreement(release, citation) {
  const subjects = [release?.intent?.subject, release?.policy?.subject];
  if (subjects.some((subject) => typeof subject?.id !== "string")) throw invalid("release_record_invalid", OPTIONS.expectedRelease);
  const agree = subjects.every(({ id, hedera_network: network }) => (
    id === citation.datasetKey && (network === undefined || network === citation.network)
  ));
  if (!agree) throw invalid("expectations_disagree");
}

// The verifier's recipient check: the inventory, your policy, and the bytes in memory that they were decided on.
async function receive({ sdk, recipient }, reference, bundle, deliveryDir) {
  try {
    return await recipient.receiveDataset(sdk, { reference, bundle, deliveryDir });
  } catch (e) {
    if (recipient.RecipientInputError !== undefined && e instanceof recipient.RecipientInputError) {
      throw invalid("release_check_refused", null, null, e.message);
    }
    if (e instanceof TypeError || e instanceof RangeError) throw invalid("release_record_invalid", OPTIONS.expectedRelease);
    throw failed("delivery_unreadable", OPTIONS.files);
  }
}

// Explorer's fingerprint for the expected version, or null unless every answer that carries one says the same.
function reportedFingerprint({ error, resolve: resolved, observe }) {
  if (error !== null || resolved?.outcome.kind !== "publication_resolution") return null;
  const facts = (from) => ["datasetId", "version", "datasetFingerprint", "manifestHash", "publication"].map((name) => from?.[name]);
  const first = resolved.outcome.observation;
  if (observe?.outcome.kind === "publication_observation"
    && !isDeepStrictEqual(facts(first), facts(observe.outcome.explorer?.observation))) return null;
  const { datasetFingerprint } = first;
  return typeof datasetFingerprint === "string" && /^[0-9a-f]{128}$/.test(datasetFingerprint) ? datasetFingerprint : null;
}

/**
 * Takes the seven paths, named as in OPTIONS. Returns { report, files }. `files` is a Map of relative path to the exact bytes
 * that were checked when report.result is "corresponds", and null otherwise. Use those bytes; do not read the folder again.
 */
export async function recheckDelivery(input, limitMs) {
  const reasons = [];
  const report = {
    result: "check_failed",
    reasons,
    citation: { result: "not_checked", expected: null, received: null, differs: [] },
    policy: { result: "not_checked" },
    inventory: { result: "not_checked" },
    publication: { result: "not_checked", resolve: null, observe: null, error: null },
    fingerprint: { result: "not_compared", ...FINGERPRINT, local: null, explorer: null },
    error: null,
  };
  try {
    for (const [key, name] of Object.entries(OPTIONS)) if (typeof input?.[key] !== "string" || input[key] === "") throw invalid("usage", name);
    const paths = Object.fromEntries(Object.keys(OPTIONS).map((key) => [key, resolve(input[key])]));
    await requireSeparate(paths);
    let client;
    try {
      ({ client } = await loadInstallation(paths.server));
    } catch {
      throw failed("server_not_installed", OPTIONS.server);
    }
    const verifier = await loadVerifier(paths.verifier);

    // Yours first, and only then what was received.
    const expected = await reading("expectedCitation", readReference(paths.expectedCitation, client));
    const release = await reading("expectedRelease", readJson(paths.expectedRelease, client, JSON_BYTES));
    requireAgreement(release, expected);
    const received = await reading("citation", readReference(paths.citation, client));
    const bundle = await reading("bundle", readJson(paths.bundle, client, JSON_BYTES));

    const same = client.sameDatasetRef(expected, received);
    report.citation = { result: same ? "same" : "different", expected, received, differs: FIELDS.filter((name) => expected[name] !== received[name]) };
    if (!same) reasons.push("citation_differs");

    // Recomputed from the parsed bundle, and used only once the files are shown to be what that same object describes.
    let recomputed;
    try {
      recomputed = verifier.sdk.verifyDatasetV1Bundle(bundle);
    } catch {
      throw invalid("bundle_invalid", OPTIONS.bundle);
    }
    const { summary, files } = await receive(verifier, release, bundle, paths.files);
    const { decision: policy, scope: _files, ...verified } = summary.verifier;
    const { decision: inventory, scope: _entries, ...folder } = summary.folder;
    report.policy = { result: policy, ...verified };
    report.inventory = { result: inventory, ...folder };
    // An incomplete listing can make a file look missing. It shows no difference by itself, except by what it did list.
    if (inventory !== "allow") {
      const differs = folder.unexpected.length > 0 || folder.unsupported.length > 0 || (folder.missing.length > 0 && !folder.truncated);
      reasons.push(differs ? "inventory_differs" : "inventory_unresolved");
    }
    if (policy !== "allow") {
      const differs = !folder.truncated && verified.findings.some(({ outcome }) => outcome === "fail");
      reasons.push(differs ? "release_differs" : "release_unresolved");
    }
    const admitted = summary.outcome === "allow" && files !== null && recomputed.ok && recomputed.computed.dataset_key === expected.datasetKey;
    if (admitted) report.fingerprint.local = recomputed.computed.dataset_fingerprint;

    if (same && admitted && reasons.length === 0) {
      // Your copy of the citation, never the received one. It is read again there, so it must still say the same.
      const { reference, ...publication } = await recheckCitation(paths.server, paths.expectedCitation, limitMs);
      if (reference === null || !client.sameDatasetRef(reference, expected)) throw failed("expectation_changed", OPTIONS.expectedCitation);
      report.publication = publication;
      if (publication.result !== "observed") {
        reasons.push(publication.result === "not_confirmed" ? "publication_not_confirmed" : "publication_not_established");
      }
      const { local } = report.fingerprint;
      const explorer = reportedFingerprint(publication);
      if (explorer !== null) report.fingerprint = { ...report.fingerprint, result: explorer === local ? "same" : "different", explorer };
      if (report.fingerprint.result === "different") reasons.push("fingerprint_differs");
      if (publication.result === "observed" && explorer === null) reasons.push("fingerprint_not_comparable");
    }

    // Success is every check by name, not the absence of a reason.
    const corresponds = reasons.length === 0 && admitted && report.citation.result === "same" && report.policy.result === "allow"
      && report.inventory.result === "allow" && report.publication.result === "observed" && report.fingerprint.result === "same";
    if (corresponds) report.result = "corresponds";
    else report.result = reasons.some((reason) => REASONS[reason][0]) ? "mismatch" : "not_established";
    return { report, files: corresponds ? files : null };
  } catch (e) {
    const refusal = e instanceof Refusal ? e : failed("unexpected");
    report.result = refusal.result;
    report.error = refusal.error;
    return { report, files: null };
  }
}

function readArguments(args) {
  try {
    const options = Object.fromEntries(Object.values(OPTIONS).map((name) => [name, { type: "string", multiple: true }]));
    const { values } = parseArgs({ args, options, strict: true, allowPositionals: false });
    // An option that is missing or given twice is left out here, and refused as usage.
    return Object.fromEntries(Object.entries(OPTIONS).map(([key, name]) => [key, values[name]?.length === 1 ? values[name][0] : undefined]));
  } catch {
    return {};
  }
}

async function main(args) {
  const { report } = await recheckDelivery(readArguments(args));
  const { error } = report;
  if (error?.code === "usage") console.error(USAGE);
  const about = [error?.input, error?.field].filter((part) => part).join(", ");
  console.error(`${report.result}${error ? `: ${error.code}${about ? ` (${about})` : ""}${error.detail ? `. ${error.detail}` : ""}` : ""}`);
  for (const reason of report.reasons) console.error(`${reason}: ${REASONS[reason][1]}`);
  console.log(JSON.stringify(report));
  process.exitCode = EXIT[report.result];
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
