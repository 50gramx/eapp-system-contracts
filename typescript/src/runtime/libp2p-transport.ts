// libp2p carrier for contract calls: the gram's /epn/call protocol, exactly as
// epn-daemon internal/p2p/call.go frames it.
//
// FRAMING. One JSON object per line ("\n"-terminated, UTF-8), both ways. Go's
// []byte fields are standard base64 with padding; "b" is therefore the base64
// of the protobuf message bytes.
//
//   header   {"m":"/community.apps.gramx.fifty.zero.<org>.<app>.<Svc>/<Code>",
//             "meta":{"epn-gram":[..],"epn-version":[..],"epn-approval":[..]},
//             "b":"<b64 request>", "grant":{epn.call.v1 DelegationEnvelope},
//             "kind":"client"|"bidi"}                      (kind: 1.1.0 only; no "b")
//   request  {"b":"<b64>"} per message after a kind header, then {"end":true}
//            (an absent "b" is the empty message)
//   answer   {"b":"<b64>"} ... then {"done":true}
//            or {"s":"<b64 google.rpc.Status>"} as the final frame on failure
//
// /epn/call/1.0.0 carries unary + server-streaming (one request, in the header);
// /epn/call/1.1.0 adds client-streaming and bidirectional. The version is the
// capability flag: a gram that predates 1.1.0 fails the negotiation, which is
// mapped to Unimplemented.

import { ContractCallError, b64, methodPath, unb64, type CallOptions, type Receipt, type Transport } from "./transport.js";
import { statusToError } from "./status.js";

export const CALL_PROTOCOL = "/epn/call/1.0.0";
export const CALL_STREAM_PROTOCOL = "/epn/call/1.1.0";

/** The slice of a libp2p stream we use (js-libp2p v2: async-iterable source plus send/closeWrite/close). */
export interface Libp2pStreamLike {
  send(data: Uint8Array): boolean | Promise<void | boolean>;
  /** Half-close: no more bytes from us, keep reading. */
  closeWrite?(): Promise<void>;
  close(): Promise<void>;
  abort?(err: Error): void;
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array | { subarray(): Uint8Array }>;
}

/** The slice of a libp2p node we use. */
export interface Libp2pLike {
  dialProtocol(
    peer: unknown,
    protocol: string,
    opts?: { signal?: AbortSignal; runOnLimitedConnection?: boolean },
  ): Promise<Libp2pStreamLike>;
}

interface Header {
  kind?: "client" | "bidi";
  m: string;
  meta?: Record<string, string[]>;
  b?: string;
  grant?: unknown;
}

interface AnswerFrame {
  b?: string;
  done?: boolean;
  s?: string;
}

const te = new TextEncoder();

function encodeLine(o: unknown): Uint8Array {
  return te.encode(`${JSON.stringify(o)}\n`);
}

function header(org: string, app: string, code: string, opts: CallOptions | undefined, kind: Header["kind"], request?: Uint8Array): Header {
  const h: Header = { m: methodPath(org, app, code) };
  if (kind) h.kind = kind;
  const meta: Record<string, string[]> = {};
  if (opts?.targetHint) meta["epn-gram"] = [opts.targetHint];
  if (opts?.version) meta["epn-version"] = [opts.version];
  if (opts?.approvalId) meta["epn-approval"] = [opts.approvalId];
  if (Object.keys(meta).length) h.meta = meta;
  if (request && request.length) h.b = b64(request);
  if (opts?.grant) {
    try {
      h.grant = JSON.parse(new TextDecoder().decode(opts.grant));
    } catch {
      throw new ContractCallError("InvalidArgument", "grant is not the JSON of an epn.call.v1 envelope", { grpcCode: 3 });
    }
  }
  return h;
}

/** Newline-delimited lines of a libp2p byte stream (UTF-8 safe across chunks). */
async function* readLines(stream: AsyncIterable<Uint8Array | { subarray(): Uint8Array }>): AsyncGenerator<string> {
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of stream) {
    buf += dec.decode(chunk instanceof Uint8Array ? chunk : chunk.subarray(), { stream: true });
    for (;;) {
      const nl = buf.indexOf("\n");
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield line;
    }
  }
  const rest = (buf + dec.decode()).trim();
  if (rest) yield rest;
}

/** Answer messages of one call; throws the gram's status on failure. */
async function* answers(s: Libp2pStreamLike): AsyncGenerator<Uint8Array> {
  for await (const line of readLines(s)) {
    let f: AnswerFrame;
    try {
      f = JSON.parse(line) as AnswerFrame;
    } catch {
      throw new ContractCallError("Unavailable", "that gram's answer was unreadable", { grpcCode: 14 });
    }
    if (typeof f.s === "string") throw statusToError(unb64(f.s));
    if (f.done) return;
    yield f.b ? unb64(f.b) : new Uint8Array(0);
  }
  throw new ContractCallError("Unavailable", "that gram did not finish its answer", { grpcCode: 14 });
}

export class Libp2pTransport implements Transport {
  constructor(
    private readonly node: Libp2pLike,
    /** Peer to dial (PeerId / Multiaddr), or a function resolving it per call. */
    private readonly peer: unknown,
    /** Accept a relayed (limited) connection; calls are small JSON, which the cap is sized for. */
    private readonly runOnLimitedConnection = true,
  ) {}

  /** The call frames carry no receipt; receipts are read from the gram's ledger, not this carrier. */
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
    const h = header(org, app, code, opts, undefined, request);
    const s = await this.open(CALL_PROTOCOL, opts);
    try {
      await s.send(encodeLine(h));
      await s.closeWrite?.();
      yield* answers(s);
    } finally {
      await s.close().catch(() => undefined);
    }
  }

  async clientStream(org: string, app: string, code: string, requests: AsyncIterable<Uint8Array>, opts?: CallOptions): Promise<Uint8Array> {
    let result: Uint8Array | undefined;
    for await (const r of this.callerStream("client", org, app, code, requests, opts)) result = r;
    if (!result) throw new ContractCallError("Unavailable", `${code}: empty response`, { grpcCode: 14 });
    return result;
  }

  bidi(org: string, app: string, code: string, requests: AsyncIterable<Uint8Array>, opts?: CallOptions): AsyncIterable<Uint8Array> {
    return this.callerStream("bidi", org, app, code, requests, opts);
  }

  private async *callerStream(
    kind: "client" | "bidi",
    org: string,
    app: string,
    code: string,
    requests: AsyncIterable<Uint8Array>,
    opts?: CallOptions,
  ): AsyncGenerator<Uint8Array> {
    const h = header(org, app, code, opts, kind);
    const s = await this.open(CALL_STREAM_PROTOCOL, opts);
    // Requests are pumped while answers are read (bidi interleaves). If a send
    // fails the gram has usually already answered; the answer carries the real
    // reason, so the pump's own failure is dropped.
    const pump = (async () => {
      try {
        await s.send(encodeLine(h));
        for await (const m of requests) await s.send(encodeLine(m.length ? { b: b64(m) } : {}));
        await s.send(encodeLine({ end: true }));
        await s.closeWrite?.();
      } catch {
        /* see above */
      }
    })();
    try {
      yield* answers(s);
    } finally {
      await s.close().catch(() => undefined);
      void pump;
    }
  }

  private async open(protocol: string, opts?: CallOptions): Promise<Libp2pStreamLike> {
    const peer = typeof this.peer === "function" ? (this.peer as () => unknown)() : this.peer;
    let s: Libp2pStreamLike;
    try {
      s = await this.node.dialProtocol(peer, protocol, { signal: opts?.signal, runOnLimitedConnection: this.runOnLimitedConnection });
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (protocol === CALL_STREAM_PROTOCOL && /protocol(s)? not supported|failed to negotiate/i.test(m)) {
        throw new ContractCallError("Unimplemented", "that gram is too old for client or bidirectional streaming (/epn/call/1.1.0)", { grpcCode: 12 });
      }
      throw new ContractCallError("Unavailable", `that gram is not reachable now (or does not speak /epn/call): ${m}`, { grpcCode: 14 });
    }
    const sig = opts?.signal;
    if (sig) {
      const stop = () => s.abort?.(new Error("call aborted"));
      if (sig.aborted) stop();
      else sig.addEventListener("abort", stop, { once: true });
    }
    return s;
  }
}
