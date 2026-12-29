// Owner-run live check of the real executable against the public Explorer. NOT part of `npm test`: it sends real requests.
//
//   node test/live/explorer.ts <testnet|mainnet> search <query>
//   node test/live/explorer.ts <testnet|mainnet> resolve <datasetKey> <datasetVersionId>
//
// One run qualifies that one operation on that one network, in a child process only, and sends at most one GET. It also
// asks for the other three combinations, which must be refused without a request. The printed summary holds outcome
// codes, counts, references and times: no titles and no response text. Exit 0 means the server behaved as specified,
// which includes a clean refusal by Explorer or the network; read `outcome` for what was found.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const [network, operation, ...rest] = process.argv.slice(2);
const usable = (network === "testnet" || network === "mainnet")
  && ((operation === "search" && rest.length === 1) || (operation === "resolve" && rest.length === 2));
if (!usable) {
  console.error("usage: explorer.ts <testnet|mainnet> search <query> | <testnet|mainnet> resolve <datasetKey> <datasetVersionId>");
  process.exit(2);
}

const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
const TOOL = { search: "vera.search_public_evidence", resolve: "vera.resolve_public_evidence" };
const args = (net: string, op: string): object => (op === "search"
  ? { type: "dataset", network: net, q: operation === "search" ? rest[0] : "demo", limit: 5 }
  : { type: "dataset", network: net, datasetKey: operation === "resolve" ? rest[0] : "demo", datasetVersionId: operation === "resolve" ? rest[1] : "1a111111-2222-4333-8444-55555555555f" });
const call = (id: string, name: string, input: object) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: input, _meta: META } });
const others = ["testnet", "mainnet"].flatMap((n) => (["search", "resolve"] as const).map((o) => [n, o] as const)).filter(([n, o]) => n !== network || o !== operation);

const child = spawn(process.execPath, ["--import", at("../fixtures/source-client.ts"), "--import", at("./explorer-child.ts"), at("../../src/cli.ts")], {
  env: { LIVE_QUALIFY: `${network}.${operation}` }, shell: false, stdio: ["pipe", "pipe", "pipe"],
});
const limit = setTimeout(() => { child.kill("SIGKILL"); }, 20000);
let out = "";
let err = "";
const from = performance.now();
let took = 0;
child.stderr.setEncoding("utf8").on("data", (t: string) => { err += t; });
child.stdout.setEncoding("utf8").on("data", (t: string) => {
  out += t;
  if (took === 0 && out.includes('"id":"read"')) took = performance.now() - from;
  if (out.split("\n").length - 1 === others.length + 2) child.stdin.end();
});
for (const m of [call("caps", "vera.get_capabilities", {}), ...others.map(([n, o]) => call(`${n}.${o}`, TOOL[o], args(n, o))), call("read", TOOL[operation as "search" | "resolve"], args(network, operation as string))]) child.stdin.write(`${JSON.stringify(m)}\n`);

child.on("close", (code) => {
  clearTimeout(limit);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const frames = new Map(out.split("\n").slice(0, -1).map((l) => JSON.parse(l) as any).map((f) => [f.id, f.result?.structuredContent?.outcome]));
  const read = frames.get("read");
  const refused = others.map(([n, o]) => [`${n}.${o}`, frames.get(`${n}.${o}`)?.reasonCode]);
  const expected = others.map(([n, o]) => [`${n}.${o}`, n === network ? "operation_disabled" : "network_disabled"]);
  const { kind, status, reasonCode, failure, retryable, error, hasMore, excluded, candidates } = read ?? {};
  const summary = {
    qualified: `${network}.${operation}`, networks: frames.get("caps")?.client?.networks, refused: Object.fromEntries(refused),
    outcome: { kind, status, reasonCode, failure, retryable, error, hasMore, excluded },
    ...(Array.isArray(candidates) && { candidates: candidates.map((c) => c.ref) }),
    ...(kind === "publication_resolution" && { publication: read.observation.publication, check: read.observation.check }),
    milliseconds: Math.round(took), exit: code, stderr: err,
  };
  console.log(JSON.stringify(summary, null, 2));
  const clean = code === 0 && err === "" && read !== undefined && JSON.stringify(refused) === JSON.stringify(expected) && !/owner_user_id|matrix_path/.test(out);
  process.exitCode = clean ? 0 : 1;
});
