// libp2p carrier for contract calls over /epn/call/1.0.0.
//
// SKELETON. The envelope below is a PLACEHOLDER (hand-rolled protobuf-style
// fields) and MUST be aligned with the final wire format in epn-daemon before
// use against a real gram. Framing assumed: unsigned-varint length prefix per
// message, request written once, answers read as length-prefixed frames until
// the stream ends or an end marker arrives.
//
// Request  (placeholder): 1 code, 2 version, 3 request bytes, 4 target hint,
//                         5 caller grant, 6 approval id, 7 org, 8 app
// Response (placeholder): 1 result bytes, 2 error text, 3 receipt bytes,
//                         4 end-of-stream marker

import { ContractCallError, type CallOptions, type Receipt, type Transport } from "./transport.js";

export const CALL_PROTOCOL = "/epn/call/1.0.0";

/** The slice of a libp2p stream we use (js-libp2p v2: async-iterable source plus send/close). */
export interface Libp2pStreamLike {
  send(data: Uint8Array): boolean | Promise<void | boolean>;
  close(): Promise<void>;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array | { subarray(): Uint8Array }>;
}

/** The slice of a libp2p node we use. */
export interface Libp2pLike {
  dialProtocol(peer: unknown, protocol: string, opts?: { signal?: AbortSignal }): Promise<Libp2pStreamLike>;
}

export class Libp2pTransport implements Transport {
  private receipt: Receipt | undefined;
  constructor(
    private readonly node: Libp2pLike,
    /** Peer to dial (PeerId / Multiaddr), or a function resolving it per call. */
    private readonly peer: unknown,
  ) {}

  lastReceipt(): Receipt | undefined {
    return this.receipt;
  }

  async unary(org: string, app: string, code: string, request: Uint8Array, opts?: CallOptions): Promise<Uint8Array> {
    let result: Uint8Array | undefined;
    for await (const r of this.stream(org, app, code, request, opts)) result = r;
    if (!result) throw new ContractCallError(code, "empty response");
    return result;
  }

  async *stream(org: string, app: string, code: string, request: Uint8Array, opts?: CallOptions): AsyncIterable<Uint8Array> {
    const peer = typeof this.peer === "function" ? (this.peer as () => unknown)() : this.peer;
    const s = await this.node.dialProtocol(peer, CALL_PROTOCOL, { signal: opts?.signal });
    try {
      await s.send(frame(encodeEnvelope(org, app, code, request, opts)));
      const reader = new FrameReader();
      for await (const chunk of s) {
        const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray();
        for (const msg of reader.push(bytes)) {
          const resp = decodeResponse(msg);
          if (resp.error) throw new ContractCallError(code, resp.error);
          if (resp.receipt) this.receipt = { raw: resp.receipt };
          if (resp.result) yield resp.result;
          if (resp.end) return;
        }
      }
    } finally {
      await s.close().catch(() => undefined);
    }
  }
}

// ---- placeholder envelope codec (to be replaced by the daemon's schema) ----

const te = new TextEncoder();
const td = new TextDecoder();

function varint(n: number): number[] {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n % 128) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function field(tag: number, data: Uint8Array): Uint8Array {
  return concat([Uint8Array.from(varint((tag << 3) | 2)), Uint8Array.from(varint(data.length)), data]);
}

function encodeEnvelope(org: string, app: string, code: string, request: Uint8Array, opts?: CallOptions): Uint8Array {
  const parts = [field(1, te.encode(code)), field(3, request), field(7, te.encode(org)), field(8, te.encode(app))];
  if (opts?.version) parts.push(field(2, te.encode(opts.version)));
  if (opts?.targetHint) parts.push(field(4, te.encode(opts.targetHint)));
  if (opts?.grant) parts.push(field(5, opts.grant));
  if (opts?.approvalId) parts.push(field(6, te.encode(opts.approvalId)));
  return concat(parts);
}

interface Response {
  result?: Uint8Array;
  error?: string;
  receipt?: Uint8Array;
  end?: boolean;
}

function decodeResponse(buf: Uint8Array): Response {
  const r: Response = {};
  let i = 0;
  const readVarint = (): number => {
    let n = 0;
    let shift = 0;
    for (;;) {
      const b = buf[i++];
      n += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return n;
      shift += 7;
    }
  };
  while (i < buf.length) {
    const key = readVarint();
    const tag = key >> 3;
    const wire = key & 7;
    if (wire === 0) {
      const v = readVarint();
      if (tag === 4) r.end = v !== 0;
      continue;
    }
    if (wire !== 2) throw new ContractCallError("decode", `unsupported wire type ${wire}`);
    const len = readVarint();
    const data = buf.subarray(i, i + len);
    i += len;
    if (tag === 1) r.result = data;
    else if (tag === 2) r.error = td.decode(data);
    else if (tag === 3) r.receipt = data;
  }
  return r;
}

/** Unsigned-varint length prefix. */
function frame(msg: Uint8Array): Uint8Array {
  return concat([Uint8Array.from(varint(msg.length)), msg]);
}

class FrameReader {
  private buf: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): Uint8Array[] {
    this.buf = concat([this.buf, chunk]);
    const out: Uint8Array[] = [];
    for (;;) {
      let n = 0;
      let shift = 0;
      let i = 0;
      let ok = false;
      while (i < this.buf.length) {
        const b = this.buf[i++];
        n += (b & 0x7f) * 2 ** shift;
        if (!(b & 0x80)) {
          ok = true;
          break;
        }
        shift += 7;
      }
      if (!ok || this.buf.length - i < n) return out;
      out.push(this.buf.slice(i, i + n));
      this.buf = this.buf.slice(i + n);
    }
  }
}
