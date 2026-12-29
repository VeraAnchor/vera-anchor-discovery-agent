// Synthetic, inert fixtures (03:70-84, 02:143). No real identities or live data.
export const D = "11111111-1111-4111-8111-111111111111";
export const V = "22222222-2222-4222-8222-222222222222";
export const W = "33333333-3333-4333-8333-333333333333";
export const DIGEST = "b751850b1a57168a5693cd924b6b096e08f621827444f70d884f5d0240d2712e10e116e9192af3c91a7ec57647e3934057340b4cf408d5a56592f8274eec53f0";

export const ref = () => ({ type: "dataset", network: "testnet", datasetKey: "demo", datasetVersionId: V });

export const versionLocator = () => ({
  network: "testnet", entityKind: "dataset_version", entityId: V,
  topicId: "0.0.123", sequenceNumber: 7, messageId: "7@0.0.123", transactionId: null as string | null,
});

export const explorerResolved = (publication: unknown = versionLocator()) => ({
  source: "explorer", status: "resolved", reasonCode: null,
  observation: { ref: ref(), datasetId: D, version: 1, datasetFingerprint: "a".repeat(128), manifestHash: null, publication },
});

export const mirrorResolved = (transaction: unknown = null) => ({
  source: "mirror", status: "resolved", reasonCode: null,
  observation: {
    network: "testnet", topicId: "0.0.123", sequenceNumber: 7, consensusTimestamp: "1700000000.123456789",
    messageSha3_512: DIGEST, messageBytes: 3, transaction,
  },
});

export const skip = (reasonCode: string) => ({ source: "mirror", status: "not_attempted", reasonCode, observation: null });

export const snapshotInput = () => ({ ref: ref(), explorer: explorerResolved(), mirror: mirrorResolved() });

export function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(isDeepFrozen);
}
