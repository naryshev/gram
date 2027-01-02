import { lookup } from "node:dns/promises";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import tls from "node:tls";
import { isValidAppDomain } from "@gram/api-client";

export const DOMAIN_PROOF_MAX_BYTES = 16 * 1024;
export const DOMAIN_PROOF_TIMEOUT_MS = 5_000;

const blocked4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked4.addSubnet(net, bits, "ipv4");
}

const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new BlockList();
for (const [net, bits] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  blocked6.addSubnet(net, bits, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked4.check(address, "ipv4");
  if (family === 6) {
    if (address.includes("%")) return false;
    return global6.check(address, "ipv6") && !blocked6.check(address, "ipv6");
  }
  return false;
}

export class DomainProofError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export type DomainResolver = (host: string) => Promise<Array<{ address: string; family: number }>>;
export type PinnedTransport = (url: URL, address: string, signal: AbortSignal) => Promise<Response>;

export async function readBoundedBody(res: Response, signal?: AbortSignal): Promise<string> {
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) > DOMAIN_PROOF_MAX_BYTES) {
    void res.body?.cancel().catch(() => undefined);
    throw new DomainProofError("body_too_large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > DOMAIN_PROOF_MAX_BYTES) throw new DomainProofError("body_too_large");
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function withAbort<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export const pinnedHttpsTransport: PinnedTransport = (url, address, signal) =>
  new Promise<Response>((resolve, reject) => {
    const host = url.hostname;
    const req = https.request(
      {
        protocol: "https:",
        host: address,
        family: isIP(address),
        port: 443,
        method: "GET",
        path: url.pathname + url.search,
        servername: host,
        checkServerIdentity: (_name, cert) => tls.checkServerIdentity(host, cert),
        headers: { host, accept: "application/json" },
        agent: false,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        const headers = new Headers();
        for (const name of ["location", "content-type", "content-length"]) {
          const value = res.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        if (status !== 200) {
          res.destroy();
          resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 502, headers }));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        if (Number(headers.get("content-length") ?? "0") > DOMAIN_PROOF_MAX_BYTES) {
          reject(new DomainProofError("body_too_large"));
          res.destroy();
          return;
        }
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > DOMAIN_PROOF_MAX_BYTES) {
            reject(new DomainProofError("body_too_large"));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status, headers })));
        res.on("error", reject);
        res.on("aborted", () => reject(new DomainProofError("fetch_failed")));
      },
    );
    req.on("error", reject);
    req.end();
  });

const defaultResolver: DomainResolver = (host) => lookup(host, { all: true, verbatim: true });

export function createDomainProofFetch(
  options: { resolve?: DomainResolver; transport?: PinnedTransport } = {},
): typeof fetch {
  const resolve = options.resolve ?? defaultResolver;
  const transport = options.transport ?? pinnedHttpsTransport;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.protocol !== "https:" || url.port !== "" || url.username || url.password || !isValidAppDomain(url.hostname)) {
      throw new DomainProofError("address_rejected");
    }
    const signal = init?.signal ?? AbortSignal.timeout(DOMAIN_PROOF_TIMEOUT_MS);
    const addresses = await withAbort(resolve(url.hostname), signal);
    if (addresses.length === 0) throw new DomainProofError("fetch_failed");
    if (addresses.some((a) => !isPublicAddress(a.address))) {
      throw new DomainProofError("address_rejected");
    }
    return transport(url, addresses[0]!.address, signal);
  }) as typeof fetch;
}

export const secureDomainProofFetch: typeof fetch = createDomainProofFetch();
