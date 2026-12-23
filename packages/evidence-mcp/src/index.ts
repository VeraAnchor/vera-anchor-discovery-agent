// The supported surface for the later Node transport and MCP adapter. Everything else is internal: result builders,
// schema tables, call supervision and the simulated-qualification boundary (createGatedCore) are deliberately absent.
export { createCore, QUALIFIED, TOOLS } from "./tools.ts";
export type {
  CallOptions, CallOutcome, CoreConstruction, CoreDeps, EvidenceClientPort, EvidenceCore, Parsed, QualificationFlags,
  ToolDescriptor,
} from "./tools.ts";
export { createInboundGuard, createInFlight, encodeOutbound, fitToolResponse, rpcErrorMessage } from "./frames.ts";
export type { Encoded, FittedResponse, InboundDeps, InboundEvent, InboundGuard, InFlight, RequestId } from "./frames.ts";
export { LIMITS, SERVER_NAME } from "./schemas.ts";
export type { JsonSchema, Network, Remedy, ToolName } from "./schemas.ts";
export type { Admission, Permit, Scheduler } from "./admission.ts";
export type { Envelope, Outcome, ToolResult } from "./project.ts";
