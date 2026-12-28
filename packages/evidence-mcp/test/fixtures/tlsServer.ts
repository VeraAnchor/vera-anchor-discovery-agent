// Test-only: a TLS server on loopback, and a NodeHttp that sends the transport's connection there instead of to the public
// address it checked. Everything else the transport asks of Node is passed on unchanged. The self-signed
// certificates and their keys exist for these tests alone and are trusted by nothing.
import { createServer } from "node:https";
import type { Server, ServerOptions } from "node:https";
import type { RequestListener } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { NodeHttp } from "../../src/transportNode.ts";

const pem = (label: string, body: string): string => `-----BEGIN ${label}-----\n${(body.match(/.{1,64}/g) ?? []).join("\n")}\n-----END ${label}-----\n`;
// For explorer.veraanchor.com.
export const RIGHT_NAME = Object.freeze({
  key: pem("PRIVATE KEY", "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg2c/yBnzO/JqKmB8q3W3HRw52qG7jH4IYqtRlWdGbUhShRANCAATYIPRe9nJvXfRwQzcTJMcZt7kgfAvG2r4e1KA7E4XQ6+L+rtOUVrEK+Qrc4qzyH+9FJRUjRxrMSV+LP0URphAh"),
  cert: pem("CERTIFICATE", "MIIBxzCCAW2gAwIBAgIUBdWQEAzIBJgzbzsTgG6W1oNtR0swCgYIKoZIzj0EAwIwJjEkMCIGA1UEAwwbdmVyYS1ldmlkZW5jZS1tY3AgdGVzdCBvbmx5MCAXDTI2MTIyNjE2MDcwMFoYDzIxMjYxMjAyMTYwNzAwWjAmMSQwIgYDVQQDDBt2ZXJhLWV2aWRlbmNlLW1jcCB0ZXN0IG9ubHkwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATYIPRe9nJvXfRwQzcTJMcZt7kgfAvG2r4e1KA7E4XQ6+L+rtOUVrEK+Qrc4qzyH+9FJRUjRxrMSV+LP0URphAho3cwdTAdBgNVHQ4EFgQUnZ2LJSnlD160YrKuoGxBWmwFGbIwHwYDVR0jBBgwFoAUnZ2LJSnlD160YrKuoGxBWmwFGbIwDwYDVR0TAQH/BAUwAwEB/zAiBgNVHREEGzAZghdleHBsb3Jlci52ZXJhYW5jaG9yLmNvbTAKBggqhkjOPQQDAgNIADBFAiArqOFNN5QplGZzcdsSxTUyWhXAt+3MKHdcBIgX5KwmZQIhAKi2s362j05VKRSQsQX1L6Vb4Qoct+35CJsaOnkoQY7g"),
});
// For other.invalid.
export const OTHER_NAME = Object.freeze({
  key: pem("PRIVATE KEY", "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgyVV2fgXAclAtb5kJFsXqYqAhyZqEzQCGE1ituzrOADKhRANCAATh13PqC7oodGq+tbT06GKAfs9MPZZUzImlIguvuWwZaxE3vepBGPzPYjPK9URBaYx8j/1X3JaLC+AjW6P1wqID"),
  cert: pem("CERTIFICATE", "MIIBvTCCAWOgAwIBAgIUfXXuvJvxuzC3fktqD8MFCR/6FmcwCgYIKoZIzj0EAwIwJjEkMCIGA1UEAwwbdmVyYS1ldmlkZW5jZS1tY3AgdGVzdCBvbmx5MCAXDTI2MTIyNjE2MDcwMFoYDzIxMjYxMjAyMTYwNzAwWjAmMSQwIgYDVQQDDBt2ZXJhLWV2aWRlbmNlLW1jcCB0ZXN0IG9ubHkwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATh13PqC7oodGq+tbT06GKAfs9MPZZUzImlIguvuWwZaxE3vepBGPzPYjPK9URBaYx8j/1X3JaLC+AjW6P1wqIDo20wazAdBgNVHQ4EFgQUHr5oBPdjodJp7POYuV3rb+owMXIwHwYDVR0jBBgwFoAUHr5oBPdjodJp7POYuV3rb+owMXIwDwYDVR0TAQH/BAUwAwEB/zAYBgNVHREEETAPgg1vdGhlci5pbnZhbGlkMAoGCCqGSM49BAMCA0gAMEUCIQCDF1ilH8it/EJEEbkPZmTi0yOxlcB85laUzM1FrmmcwgIgF2E9Ik8P+S+/VzZ+uaDWO3SuAxpnn/ZLOLwI7YIYEsY="),
});

// For both Hedera Mirror hosts.
export const MIRROR_NAMES = Object.freeze({
  key: pem("PRIVATE KEY", "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg0RHEUwzGhzcz8ykz3fPRXRxPF8lErZqt65+plUbyLWKhRANCAAQ441vw7EBkF78a2EK6CSHgAnwRI++CyirlquOpfpvKflhjkWCMkSAfYRYBEoZ6zW7lNbQg+zzYOf2LprZFPtvs"),
  cert: pem("CERTIFICATE", "MIIB9DCCAZugAwIBAgIUCdIo4XxV35NvLO7r0W7KaGT+qGMwCgYIKoZIzj0EAwIwJjEkMCIGA1UEAwwbdmVyYS1ldmlkZW5jZS1tY3AgdGVzdCBvbmx5MCAXDTI2MTIyODE1MDMxOFoYDzIxMjYxMjA0MTUwMzE4WjAmMSQwIgYDVQQDDBt2ZXJhLWV2aWRlbmNlLW1jcCB0ZXN0IG9ubHkwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQ441vw7EBkF78a2EK6CSHgAnwRI++CyirlquOpfpvKflhjkWCMkSAfYRYBEoZ6zW7lNbQg+zzYOf2LprZFPtvso4GkMIGhMB0GA1UdDgQWBBRSIGfTEuHNfxsdqPYMPZzo3btyJTAfBgNVHSMEGDAWgBRSIGfTEuHNfxsdqPYMPZzo3btyJTAPBgNVHRMBAf8EBTADAQH/ME4GA1UdEQRHMEWCHXRlc3RuZXQubWlycm9ybm9kZS5oZWRlcmEuY29tgiRtYWlubmV0LXB1YmxpYy5taXJyb3Jub2RlLmhlZGVyYS5jb20wCgYIKoZIzj0EAwIDRwAwRAIgehwIF9HwCt4WnR5AAXerBscUyOBxP2ni4JRtY4AW8sICIAQh/k0XrNOIgtWn8ePZb14Wr0cklQsCR3723tN6JxUZ"),
});

export interface LocalServer {
  readonly port: number;
  readonly connections: () => number;
  readonly requests: { readonly method: string; readonly url: string; readonly rawHeaders: string[] }[];
  // Resolves when every connection accepted so far has closed.
  readonly drained: () => Promise<void>;
  readonly close: () => Promise<void>;
}

export async function listen(identity: ServerOptions, respond: RequestListener): Promise<LocalServer> {
  const requests: { method: string; url: string; rawHeaders: string[] }[] = [];
  const open = new Set<Socket>();
  let connections = 0;
  const server: Server = createServer({ ...identity }, (req, res) => {
    requests.push({ method: req.method ?? "", url: req.url ?? "", rawHeaders: req.rawHeaders });
    res.on("error", () => {});
    respond(req, res);
  });
  server.on("tlsClientError", () => {});
  server.on("connection", (s: Socket) => { connections++; open.add(s); s.on("error", () => {}); s.on("close", () => { open.delete(s); }); });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    requests,
    drained: async () => { await Promise.all([...open].map((s) => new Promise<void>((resolve) => { s.on("close", () => { resolve(); }); }))); },
    close: () => new Promise<void>((resolve) => { for (const s of open) s.destroy(); server.close(() => { resolve(); }); }),
  };
}

// Multicast: the kernel refuses a TCP connection to these inside connect() itself, with ENETUNREACH and before any packet,
// as it does for an ordinary address when there is no route to it.
export const NO_ROUTE = Object.freeze(["224.0.0.1", "224.0.0.2"]);

// `to` names the addresses of the next read. Its lookup answers with as many ordinary public ones, because documentation
// ranges are refused. Nothing is ever sent to these: a connection goes to the address that the public one stands for.
export function redirected(net: NodeHttp, port: number, roots: readonly string[] | null, to: () => readonly string[] = () => ["127.0.0.1"]): NodeHttp {
  const real = new Map<string, string>();
  return {
    ...net,
    resolver: () => {
      const shown = to().map((address) => {
        const n = real.size;
        const pretended = address.includes(":") ? `2606:4700::${(n + 1).toString(16)}` : `8.8.${(n >> 8) + 8}.${n & 255}`;
        real.set(pretended, address);
        return pretended;
      });
      const of = (six: boolean) => (): Promise<string[]> => Promise.resolve(shown.filter((a) => a.includes(":") === six));
      return { resolve4: of(false), resolve6: of(true), cancel: () => {} };
    },
    request: (options, onResponse) => net.request({
      ...options, port: port as 443,
      lookup: (hostname, o, callback) => {
        options.lookup(hostname, o, (error, address, family) => {
          if (Array.isArray(address)) callback(error, address.map((a) => ({ ...a, address: real.get(a.address) ?? "" })));
          else callback(error, real.get(address) ?? "", family);
        });
      },
    }, onResponse),
    ...(roots !== null && { rootCertificates: () => roots }),
  };
}
