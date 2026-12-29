// Test-only: a NodeHttp without a network. Lookups, connections and replies happen when the test says so, and every
// resource the transport takes is counted until it is given back.
import type { ClientRequest, IncomingResponse, NodeHttp, RequestOptions } from "../../src/transportNode.ts";

type Listener = (value?: unknown) => void;
function emitter() {
  const listeners = new Map<string, Listener[]>();
  return {
    on(event: string, listener: Listener): void { listeners.set(event, [...(listeners.get(event) ?? []), listener]); },
    emit(event: string, value?: unknown): number { const l = listeners.get(event) ?? []; for (const f of l) f(value); return l.length; },
  };
}
const coded = (code: string): Error => Object.assign(new Error(`SECRET ${code}`), { code });
export const tick = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });

export interface Answers { readonly v4?: string[] | string; readonly v6?: string[] | string; readonly stall?: boolean }

export function fakeNet(answers: Answers | (() => Answers) = { v4: ["8.8.8.8"] }) {
  const log: string[] = [];
  const live = { lookups: 0, agents: 0, requests: 0 };
  const calls: ReturnType<typeof exchange>[] = [];

  function exchange(options: RequestOptions, onResponse: (response: IncomingResponse) => void) {
    const req = emitter();
    const socket = emitter();
    const res = emitter();
    let destroyed = false;
    const request: ClientRequest = {
      maxHeadersCount: null, on: req.on,
      end: () => { log.push("end"); },
      destroy: () => { if (!destroyed) { destroyed = true; live.requests--; } },
    };
    const x = {
      options, request,
      destroyed: () => destroyed,
      connect(): void { req.emit("socket", socket); socket.emit("connect"); },
      secure(): void { x.connect(); socket.emit("secureConnect"); },
      // The socket alone, and then one event of it at a time, as Node reports them while it goes through the addresses.
      opened(): void { req.emit("socket", socket); },
      on: (event: "connectionAttempt" | "connectionAttemptTimeout" | "connectionAttemptFailed" | "connect" | "secureConnect"): number => socket.emit(event),
      error: (code: string): number => req.emit("error", coded(code)),
      close: (): number => req.emit("close"),
      respond(status: number, headers: Record<string, string> | [string, string][] = {}, complete = true): void {
        x.secure();
        onResponse({ statusCode: status, rawHeaders: (Array.isArray(headers) ? headers : Object.entries(headers)).flat(), complete, on: res.on });
      },
      data: (chunk: unknown): number => res.emit("data", chunk),
      end: (): number => res.emit("end"),
      abort: (event: "close" | "error"): number => res.emit(event, coded("ECONNRESET")),
    };
    return x;
  }

  const net: NodeHttp = {
    resolver: () => {
      log.push("resolver");
      live.lookups++;
      const waiting: ((e: Error) => void)[] = [];
      const a = typeof answers === "function" ? answers() : answers;
      const read = (kind: string, value: string[] | string = "ENODATA") => (hostname: string): Promise<string[]> => {
        log.push(`${kind} ${hostname}`);
        if (a.stall === true) return new Promise((_, reject) => { waiting.push(reject); });
        return typeof value === "string" ? Promise.reject(coded(value)) : Promise.resolve(value);
      };
      return {
        resolve4: read("A", a.v4), resolve6: read("AAAA", a.v6),
        cancel: () => { live.lookups--; for (const w of waiting.splice(0)) w(coded("ECANCELLED")); },
      };
    },
    agent: (options) => { log.push(`agent ${JSON.stringify(options)}`); live.agents++; return { destroy: () => { live.agents--; } }; },
    request: (options, onResponse) => { log.push("connect"); live.requests++; const x = exchange(options, onResponse); calls.push(x); return x.request; },
    rootCertificates: () => ["BUNDLED-ROOT"],
  };
  return { net, log, live, calls, idle: (): boolean => live.lookups === 0 && live.agents === 0 && live.requests === 0 };
}

export function manualScheduler() {
  const timers = new Map<number, { fn: () => void; at: number }>();
  let next = 1;
  const s = {
    t: 0, timers, set_: [] as number[],
    now: () => s.t,
    set: (fn: () => void, ms: number): unknown => { s.set_.push(ms); timers.set(next, { fn, at: s.t + ms }); return next++; },
    clear: (id: unknown): void => { timers.delete(id as number); },
    advance(ms: number): void { s.t += ms; for (const [id, x] of [...timers]) if (x.at <= s.t && timers.delete(id)) x.fn(); },
  };
  return s;
}
