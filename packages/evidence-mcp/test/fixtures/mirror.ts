// Test-only: synthetic Mirror data, and a rig that answers the Mirror transport's connections by path. The locators have the
// form of real ones. Every reply is made up, and nothing is sent.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as C from "../../../evidence-client/src/index.ts";
import { fakeNet, manualScheduler, tick } from "./fakeNet.ts";
import type { Answers } from "./fakeNet.ts";

export const V = "1a111111-2222-4333-8444-55555555555f";
export const CASES = {
  testnet: { host: "testnet.mirrornode.hedera.com", topic: "0.0.8751296", seq: 40256, tx: "0.0.5456963@1792702372.091369391", txPath: "0.0.5456963-1792702372-091369391" },
  mainnet: { host: "mainnet-public.mirrornode.hedera.com", topic: "0.0.10740907", seq: 67042, tx: "0.0.9316879@1794963233.671848914", txPath: "0.0.9316879-1794963233-671848914" },
} as const;
export const NETWORKS = ["testnet", "mainnet"] as const;
export const T = "1700000000.123456789";
export const sha3 = (text: string): string => createHash("sha3-512").update(text).digest("hex");
export const b64 = (text: string): string => Buffer.from(text).toString("base64");

export const messagePath = (n: C.Network): string => `/api/v1/topics/${CASES[n].topic}/messages/${CASES[n].seq}`;
export const windowPath = (n: C.Network, side: "before" | "after", at: string): string => (
  `/api/v1/topics/${CASES[n].topic}/messages?order=${side === "before" ? "desc" : "asc"}&limit=100&timestamp=${side === "before" ? "lte" : "gte"}%3A${at}`
);
export const txPath = (n: C.Network): string => `/api/v1/transactions/${CASES[n].txPath}`;

export const refOf = (n: C.Network): C.DatasetRef => ({ type: "dataset", network: n, datasetKey: "demo", datasetVersionId: V });
export const locatorOf = (n: C.Network, over: object = {}): C.PublicationLocator => ({
  network: n, entityKind: "dataset_version", entityId: V, topicId: CASES[n].topic, sequenceNumber: CASES[n].seq,
  messageId: `${CASES[n].seq}@${CASES[n].topic}`, transactionId: null, ...over,
});
export const requestOf = (n: C.Network, over: object = {}): C.PublicationObservationRequest => ({ ref: refOf(n), publication: locatorOf(n, over) });

// With fields of a real reply that nobody asked for.
export const row = (n: C.Network, over: object = {}): Record<string, unknown> => ({
  topic_id: CASES[n].topic, sequence_number: CASES[n].seq, consensus_timestamp: T, message: b64("abc"), chunk_info: null,
  payer_account_id: "0.0.LEAK", running_hash: "LEAK", running_hash_version: 3, ...over,
});
export const txRow = (n: C.Network, over: object = {}): Record<string, unknown> => ({
  transaction_id: CASES[n].txPath, result: "SUCCESS", consensus_timestamp: "1700000009.000000001", memo_base64: "LEAK", ...over,
});
// Part `i` of `total`, each a second apart. The locator names part 2.
export const chunk = (i: number, total: number, text: string, over: object = {}): Record<string, unknown> => row("testnet", {
  sequence_number: CASES.testnet.seq - 2 + i, consensus_timestamp: `170000000${i}.000000000`, message: b64(text),
  chunk_info: { number: i, total, initial_transaction_id: { account_id: "0.0.9", nonce: 0, scheduled: false, transaction_valid_start: "1700000000.000000001" } }, ...over,
});

// The snapshot the client makes of an outcome, next to a resolved Explorer outcome for the same publication.
export const snapshotOf = (n: C.Network, publication: C.PublicationLocator, mirror: unknown): ReturnType<typeof C.createPublicationObservationSnapshot> => (
  C.createPublicationObservationSnapshot({
    ref: refOf(n), mirror, explorer: {
      source: "explorer", status: "resolved", reasonCode: null,
      observation: { ref: refOf(n), datasetId: "aaaaaaaa-1111-4222-8333-444444444444", version: 1, datasetFingerprint: "a".repeat(128), manifestHash: null, publication },
    },
  })
);

export function mirrorRig(answers?: Answers) {
  const f = fakeNet(answers);
  const clock = manualScheduler();
  const pauses: number[] = [];
  const gate = { open: true, asked: 0 };
  return {
    ...f, clock, pauses, gate,
    deps: { net: f.net, scheduler: clock, onRetryAfter: (ms: number) => { pauses.push(ms); }, mayRead: () => { gate.asked++; return gate.open; } },
    // One entry for each GET that was started, in order.
    paths: () => f.calls.map((x) => x.options.path),
  };
}
export type MirrorRig = ReturnType<typeof mirrorRig>;
export type Call = MirrorRig["calls"][number];

export const JSON_TYPE = { "content-type": "application/json; charset=utf-8" };
export function reply(x: Call, value: unknown, status = 200, headers: Record<string, string> = JSON_TYPE): void {
  x.respond(status, headers);
  if (status !== 200) return;
  x.data(typeof value === "string" || value instanceof Uint8Array ? Buffer.from(value as string) : Buffer.from(JSON.stringify(value)));
  x.end();
}

// Answers every connection, in the order they are made, until `result` settles or nothing more happens.
export async function drive<T>(r: MirrorRig, result: Promise<T>, answer: (path: string, x: Call) => void): Promise<T> {
  let settled = false;
  const end = (): void => { settled = true; };
  result.then(end, end);
  for (let next = 0, quiet = 0; !settled && quiet < 20; quiet++) {
    await tick();
    for (; next < r.calls.length; next++) { quiet = 0; const x = r.calls[next] as Call; answer(x.options.path, x); }
  }
  assert.ok(settled, "still pending");
  return result;
}
// Rows by path. A path without an entry must not be asked for.
export const table = (replies: Record<string, unknown>) => (path: string, x: Call): void => {
  assert.ok(path in replies, `not expected: ${path}`);
  const v = replies[path];
  if (typeof v === "function") (v as (x: Call) => void)(x);
  else reply(x, v);
};
export const isIdle = (r: MirrorRig): void => { assert.deepEqual([r.live, r.clock.timers.size], [{ lookups: 0, agents: 0, requests: 0 }, 0]); };
