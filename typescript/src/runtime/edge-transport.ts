// HTTPS carrier: gRPC-web to an edge's call door (epn-daemon internal/edge/call_door.go),
// which hands the call into /epn/call. Unary and server-streaming only; gRPC-web
// cannot stream from the caller, so clientStream/bidi are not offered and
// throw Unimplemented if reached.
//
// REQUEST   POST https://<edge>/community.apps.gramx.fifty.zero.<org>.<app>.<Svc>/<Code>
//           content-type: application/grpc-web+proto   (5-byte frames: flag 0 + u32 BE length)
//           epn-grant : base64 of the epn.call.v1 DelegationEnvelope JSON
//           epn-proof : base64 of JSON {"t":<unix s>,"n":"<24 hex>","sig":"<base64>"}
//           epn-gram, epn-gramx?, epn-approval, epn-version : as on any call
// PROOF     the holder key signs the UTF-8 bytes
//             "epn.call.proof.v1\n<method>\n<targetNodeDID>\n<grantID>\n<t>\n<n>\nhex(sha256(request message))"
//           method = the URL path; target = epn-gram, or the grant's target_node_did.
//           A fresh nonce per request: the edge and the gram both refuse a reused one.
// RESPONSE  data frames (flag 0), then a trailers frame (flag 0x80) with
//           "grpc-status: N\r\ngrpc-message: <percent-encoded>\r\n"; status 0 is success.

import {
  ContractCallError,
  b64,
  methodPath,
  unb64,
  type CallOptions,
  type Receipt,
  type Transport,
} from "./transport.js";
import { grpcError, statusToError } from "./status.js";

/**
 * Signs with the HOLDER key: the private half of the key whose libp2p peer ID
 * the grant names as its holder (grant.holder_peer_id). Pluggable so the key
 * can live in WebCrypto, a hardware token or an app keystore.
 */
export interface HolderSigner {
  sign(message: Uint8Array): Promise<Uint8Array>;
}

const ED25519_PKCS8_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);

/** A signer over a WebCrypto Ed25519 private key (extractable or not). */
export function webCryptoSigner(key: CryptoKey): HolderSigner {
  return { sign: async (m) => new Uint8Array(await crypto.subtle.sign("Ed25519", key, m as BufferSource)) };
}

/**
 * A signer from a libp2p Ed25519 private key. Key format: the libp2p raw
 * private key is 64 bytes, seed(32) || public(32) (what js-libp2p's
 * `privateKey.raw` holds); a bare 32-byte seed is accepted too. The peer ID in
 * the grant is derived from the public half. Needs WebCrypto Ed25519
 * (Node 20+, Chrome 137+, Safari 17+, Firefox 129+); elsewhere pass a
 * HolderSigner built on a JS Ed25519 library instead.
 */
export async function ed25519SignerFromLibp2pKey(raw: Uint8Array): Promise<HolderSigner> {
  if (raw.length !== 32 && raw.length !== 64) throw new ContractCallError("InvalidArgument", "an Ed25519 key is 32 (seed) or 64 (libp2p raw) bytes", { grpcCode: 3 });
  const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + 32);
  pkcs8.set(ED25519_PKCS8_PREFIX);
  pkcs8.set(raw.subarray(0, 32), ED25519_PKCS8_PREFIX.length);
  const key = await crypto.subtle.importKey("pkcs8", pkcs8 as BufferSource, { name: "Ed25519" }, false, ["sign"]);
  return webCryptoSigner(key);
}

const te = new TextEncoder();
const PROOF_DOMAIN = "epn.call.proof.v1";

function hex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The exact bytes the holder signs (mirror of p2p.ProofMessage). */
export async function proofMessage(method: string, targetNodeDID: string, grantID: string, ts: number, nonce: string, body: Uint8Array): Promise<Uint8Array> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", body as BufferSource));
  return te.encode([PROOF_DOMAIN, method, targetNodeDID, grantID, String(ts), nonce, hex(h)].join("\n"));
}

export interface EdgeTransportOptions {
  /** Injected for tests / non-browser runtimes. */
  fetch?: typeof fetch;
  /** Injected clock (ms since epoch). */
  now?: () => number;
  /** Injected nonce source (24 hex chars). */
  nonce?: () => string;
}

export class EdgeTransport implements Transport {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly nonce: () => string;
  private readonly base: string;

  /** @param edge origin of the edge, e.g. "https://edge.50gramx.com" (a bare host gets https://). */
  constructor(edge: string, private readonly signer: HolderSigner, o: EdgeTransportOptions = {}) {
    this.base = (/^https?:\/\//.test(edge) ? edge : `https://${edge}`).replace(/\/+$/, "");
    this.fetchFn = o.fetch ?? ((...a) => fetch(...a));
    this.now = o.now ?? Date.now;
    this.nonce = o.nonce ?? (() => hex(crypto.getRandomValues(new Uint8Array(12))));
  }

  lastReceipt(): Receipt | undefined {
    return undefined;
  }

  async unary(org: string, app: string, code: string, request: Uint8Array, opts?: CallOptions): Promise<Uint8Array> {
    let result: Uint8Array | undefined;
    for await (const r of this.stream(org, app, code, request, opts)) result = r;
    if (!result) throw new ContractCallError("Unavailable", `${code}: empty response`, { grpcCode: 14 });
    return result;
  }

  async *stream(org: string, app: string, code: string, request: Uint8Array, opts?: CallOptions): AsyncIterable<Uint8Array> {
    if (!opts?.grant) throw new ContractCallError("Unauthenticated", "an edge call needs a grant (opts.grant)", { grpcCode: 16 });
    const method = methodPath(org, app, code);
    let grant: { id?: string; target_node_did?: string };
    try {
      grant = JSON.parse(new TextDecoder().decode(opts.grant));
    } catch {
      throw new ContractCallError("InvalidArgument", "grant is not the JSON of an epn.call.v1 envelope", { grpcCode: 3 });
    }
    const target = opts.targetHint || grant.target_node_did || "";
    const ts = Math.floor(this.now() / 1000);
    const nonce = this.nonce();
    const sig = await this.signer.sign(await proofMessage(method, target, grant.id ?? "", ts, nonce, request));
    const proof = te.encode(JSON.stringify({ t: ts, n: nonce, sig: b64(sig) }));

    const headers: Record<string, string> = {
      "content-type": "application/grpc-web+proto",
      "x-grpc-web": "1",
      accept: "application/grpc-web+proto",
      "epn-grant": b64(opts.grant),
      "epn-proof": b64(proof),
    };
    if (opts.targetHint) headers["epn-gram"] = opts.targetHint;
    if (opts.version) headers["epn-version"] = opts.version;
    if (opts.approvalId) headers["epn-approval"] = opts.approvalId;

    const res = await this.fetchFn(this.base + method, { method: "POST", headers, body: frame(0, request) as BodyInit, signal: opts.signal });
    // A trailers-only answer may carry the status in HTTP headers.
    const hdrStatus = res.headers.get("grpc-status");
    if (hdrStatus && hdrStatus !== "0") throw statusFromTrailers(`grpc-status: ${hdrStatus}\r\ngrpc-message: ${res.headers.get("grpc-message") ?? ""}`);
    if (!res.ok) throw new ContractCallError("Unavailable", `edge answered HTTP ${res.status}`, { grpcCode: 14 });
    if (!res.body) throw new ContractCallError("Unavailable", "edge sent no body", { grpcCode: 14 });

    const reader = res.body.getReader();
    let buf: Uint8Array = new Uint8Array(0);
    try {
      for (;;) {
        // Drain whole frames from the buffer.
        while (buf.length >= 5) {
          const len = new DataView(buf.buffer, buf.byteOffset + 1, 4).getUint32(0);
          if (buf.length < 5 + len) break;
          const flag = buf[0];
          const payload = buf.slice(5, 5 + len);
          buf = buf.slice(5 + len);
          if (flag & 0x80) {
            const err = statusFromTrailers(new TextDecoder().decode(payload));
            if (err) throw err;
            return;
          }
          if (flag & 1) throw new ContractCallError("Unimplemented", "compressed gRPC messages are not supported", { grpcCode: 12 });
          yield payload;
        }
        const { done, value } = await reader.read();
        if (done) break;
        buf = concat(buf, value);
      }
    } finally {
      reader.cancel().catch(() => undefined);
    }
    throw new ContractCallError("Unavailable", "the edge did not finish its answer", { grpcCode: 14 });
  }

  clientStream(): Promise<Uint8Array> {
    return Promise.reject(unimplemented());
  }

  // eslint-disable-next-line require-yield
  async *bidi(): AsyncIterable<Uint8Array> {
    throw unimplemented();
  }
}

function unimplemented(): ContractCallError {
  return new ContractCallError("Unimplemented", "client and bidirectional streams need /epn/call over libp2p; gRPC-web cannot send them", { grpcCode: 12 });
}

function frame(flag: number, msg: Uint8Array): Uint8Array<ArrayBuffer> {
  const f = new Uint8Array(5 + msg.length);
  f[0] = flag;
  new DataView(f.buffer).setUint32(1, msg.length);
  f.set(msg, 5);
  return f;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const o = new Uint8Array(a.length + b.length);
  o.set(a);
  o.set(b, a.length);
  return o;
}

/** Parse a gRPC-web trailers block; returns the error for a non-zero status, undefined for OK. */
function statusFromTrailers(text: string): ContractCallError | undefined {
  const t: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) t[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const code = Number(t["grpc-status"] ?? 2);
  if (code === 0) return undefined;
  const bin = t["grpc-status-details-bin"];
  if (bin) {
    try {
      return statusToError(unb64(bin.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(bin.length / 4) * 4, "=")));
    } catch {
      /* fall through to the plain message */
    }
  }
  let message = t["grpc-message"] ?? "";
  try {
    message = decodeURIComponent(message);
  } catch {
    /* keep raw */
  }
  return grpcError(code, message);
}
