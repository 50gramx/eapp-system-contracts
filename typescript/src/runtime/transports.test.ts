// Frames below are written by hand from epn-daemon internal/p2p/call.go
// (callRequestFrame / callInFrame / callResponseFrame, one JSON line each,
// []byte as std base64) and internal/edge/call_door.go (gRPC-web).

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Libp2pTransport, type Libp2pLike, type Libp2pStreamLike } from "./libp2p-transport.js";
import { EdgeTransport, ed25519SignerFromLibp2pKey } from "./edge-transport.js";
import { ContractCallError } from "./transport.js";

const te = new TextEncoder();
const td = new TextDecoder();
const b64 = (s: string | Uint8Array) => Buffer.from(typeof s === "string" ? te.encode(s) : s).toString("base64");

const SVC = "EAMV11002DiscoverService/EAMC11001";
const METHOD = "/community.apps.gramx.fifty.zero.epn.epn_metering.EAMV11002DiscoverService/EAMC11001";
const GRANT = { id: "g1", user_did: "did:u", target_node_did: "did:epn:gram1", holder_peer_id: "12D3holder", capability: "epn.call.v1", payload: "{\"codes\":[\"epn/epn_metering/*\"]}", cost_limit: 5, ttl: 60, requested_at: 1 };
const GRANT_BYTES = te.encode(JSON.stringify(GRANT));

// ---- fake libp2p -----------------------------------------------------------

class FakeStream implements Libp2pStreamLike {
  sent: string[] = [];
  closedWrite = false;
  closed = false;
  constructor(private readonly replay: string[]) {}
  send(d: Uint8Array) {
    this.sent.push(td.decode(d));
    return true;
  }
  async closeWrite() {
    this.closedWrite = true;
  }
  async close() {
    this.closed = true;
  }
  async *[Symbol.asyncIterator]() {
    // Re-chunk at an awkward place (mid-line, mid-UTF-8-safe ASCII) to prove line reassembly.
    const all = te.encode(this.replay.join(""));
    for (let i = 0; i < all.length; i += 7) yield { subarray: () => all.subarray(i, i + 7) };
  }
}

function node(replay: string[]) {
  const s = new FakeStream(replay);
  const dials: { protocol: string; opts: unknown }[] = [];
  const n: Libp2pLike = {
    async dialProtocol(_p, protocol, opts) {
      dials.push({ protocol, opts });
      return s;
    },
  };
  return { n, s, dials };
}

const line = (o: unknown) => `${JSON.stringify(o)}\n`;

// ---- protobuf helpers to build google.rpc.Status by hand --------------------

const varint = (n: number) => Uint8Array.from([n]); // all test values < 128
const lenv = (n: number) => (n < 128 ? [n] : [(n & 0x7f) | 0x80, n >> 7]);
const ld = (tag: number, d: Uint8Array) => Uint8Array.from([(tag << 3) | 2, ...lenv(d.length), ...d]);
const cat = (...p: Uint8Array[]) => Uint8Array.from(p.flatMap((x) => [...x]));
const status = (code: number, msg: string, details: Uint8Array[] = []) =>
  cat(Uint8Array.from([0x08]), varint(code), ld(2, te.encode(msg)), ...details.map((d) => ld(3, d)));
const any = (typeUrl: string, value: Uint8Array) => cat(ld(1, te.encode(typeUrl)), ld(2, value));
const errorInfo = (reason: string, domain: string, md: Record<string, string>) =>
  cat(ld(1, te.encode(reason)), ld(2, te.encode(domain)), ...Object.entries(md).map(([k, v]) => ld(3, cat(ld(1, te.encode(k)), ld(2, te.encode(v))))));

const REQ = Uint8Array.from([1, 2, 3]);
const RESP1 = Uint8Array.from([9, 8]);
const RESP2 = Uint8Array.from([7]);

describe("Libp2pTransport (/epn/call)", () => {
  it("unary on 1.0.0: header with b/meta/grant, answer {b} then done", async () => {
    const { n, s, dials } = node([line({ b: b64(RESP1) }), line({ done: true })]);
    const out = await new Libp2pTransport(n, "peer").unary("epn", "epn_metering", SVC, REQ, { grant: GRANT_BYTES, version: "2", approvalId: "ap1", targetHint: "did:epn:gram9" });
    expect([...out]).toEqual([...RESP1]);
    expect(dials[0].protocol).toBe("/epn/call/1.0.0");
    expect(s.sent).toHaveLength(1);
    // Exactly what Go json.Unmarshal reads into callRequestFrame.
    expect(JSON.parse(s.sent[0])).toEqual({
      m: METHOD,
      meta: { "epn-gram": ["did:epn:gram9"], "epn-version": ["2"], "epn-approval": ["ap1"] },
      b: "AQID",
      grant: GRANT,
    });
    expect(s.sent[0].endsWith("\n")).toBe(true);
    expect(s.closedWrite).toBe(true);
    expect(s.closed).toBe(true);
  });

  it("server stream on 1.0.0: several {b} frames, empty message is {}", async () => {
    const { n } = node([line({ b: b64(RESP1) }), line({}), line({ b: b64(RESP2) }), line({ done: true })]);
    const got: number[][] = [];
    for await (const m of new Libp2pTransport(n, "peer").stream("epn", "epn_metering", SVC, REQ)) got.push([...m]);
    expect(got).toEqual([[9, 8], [], [7]]);
  });

  it("client stream on 1.1.0: kind header (no b), {b} per message, {end:true}, half-close, one answer", async () => {
    const { n, s, dials } = node([line({ b: b64(RESP1) }), line({ done: true })]);
    async function* reqs() {
      yield Uint8Array.from([1]);
      yield new Uint8Array(0);
      yield Uint8Array.from([2, 3]);
    }
    const out = await new Libp2pTransport(n, "peer").clientStream!("epn", "epn_metering", SVC, reqs(), { grant: GRANT_BYTES });
    expect([...out]).toEqual([...RESP1]);
    expect(dials[0].protocol).toBe("/epn/call/1.1.0");
    await new Promise((r) => setTimeout(r, 10)); // let the request pump finish
    expect(s.sent.map((x) => JSON.parse(x))).toEqual([{ kind: "client", m: METHOD, grant: GRANT }, { b: "AQ==" }, {}, { b: "AgM=" }, { end: true }]);
    expect(s.closedWrite).toBe(true);
  });

  it("bidi on 1.1.0: interleaved answers", async () => {
    const { n, s } = node([line({ b: b64(RESP1) }), line({ b: b64(RESP2) }), line({ done: true })]);
    async function* reqs() {
      yield Uint8Array.from([1]);
    }
    const got: number[][] = [];
    for await (const m of new Libp2pTransport(n, "peer").bidi!("epn", "epn_metering", SVC, reqs())) got.push([...m]);
    expect(got).toEqual([[9, 8], [7]]);
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.parse(s.sent[0])).toEqual({ kind: "bidi", m: METHOD });
    expect(JSON.parse(s.sent.at(-1)!)).toEqual({ end: true });
  });

  it("status error carries gRPC code, message and details", async () => {
    const detail = any("type.googleapis.com/google.rpc.ErrorInfo", errorInfo("QUOTA", "epn.call", { who: "me" }));
    const { n } = node([line({ b: b64(RESP1) }), line({ s: b64(status(8, "slow down", [detail])) })]);
    const got: Uint8Array[] = [];
    let err: ContractCallError | undefined;
    try {
      for await (const m of new Libp2pTransport(n, "peer").stream("epn", "epn_metering", SVC, REQ)) got.push(m);
    } catch (e) {
      err = e as ContractCallError;
    }
    expect(got).toHaveLength(1);
    expect(err).toBeInstanceOf(ContractCallError);
    expect(err!.code).toBe("ResourceExhausted");
    expect(err!.grpcCode).toBe(8);
    expect(err!.message).toContain("slow down");
    expect(err!.details).toHaveLength(1);
    expect(err!.reason).toBe("QUOTA");
    expect(err!.metadata).toEqual({ who: "me" });
    expect(err!.needsApproval).toBe(false);
  });

  it("NEEDS_APPROVAL surfaces the approval id", async () => {
    // internal/grpc/call_pipeline.go needsApproval(): FailedPrecondition + ErrorInfo.
    const detail = any(
      "type.googleapis.com/google.rpc.ErrorInfo",
      errorInfo("NEEDS_APPROVAL", "epn.call", { approval_id: "card-42", capability: "epn/epn_wallet/EAMC1", mode: "ask", state: "pending" }),
    );
    const { n } = node([line({ s: b64(status(9, "needs approval: epn/epn_wallet/EAMC1", [detail])) })]);
    const err = await new Libp2pTransport(n, "peer").unary("epn", "epn_metering", SVC, REQ).catch((e) => e as ContractCallError);
    expect(err).toBeInstanceOf(ContractCallError);
    expect((err as ContractCallError).code).toBe("FailedPrecondition");
    expect((err as ContractCallError).needsApproval).toBe(true);
    expect((err as ContractCallError).approvalId).toBe("card-42");
    expect((err as ContractCallError).metadata?.mode).toBe("ask");
  });

  it("a stream that ends without done is Unavailable; a 1.1.0 negotiation failure is Unimplemented", async () => {
    const { n } = node([line({ b: b64(RESP1) })]);
        const t = new Libp2pTransport(n, "peer");
    await expect((async () => { for await (const _ of t.stream("epn", "epn_metering", SVC, REQ)) void _; })()).rejects.toMatchObject({ grpcCode: 14 });
    const old: Libp2pLike = { dialProtocol: async () => { throw new Error("protocols not supported: /epn/call/1.1.0"); } };
    await expect(new Libp2pTransport(old, "p").clientStream!("epn", "epn_metering", SVC, (async function* () {})())).rejects.toMatchObject({ code: "Unimplemented" });
  });
});

// ---- edge -------------------------------------------------------------------

function grpcFrame(flag: number, msg: Uint8Array): Uint8Array {
  const f = new Uint8Array(5 + msg.length);
  f[0] = flag;
  new DataView(f.buffer).setUint32(1, msg.length);
  f.set(msg, 5);
  return f;
}
const trailers = (s: string) => grpcFrame(0x80, te.encode(s));

function fakeFetch(chunks: Uint8Array[], calls: { url: string; init: RequestInit }[]): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(ch);
        c.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/grpc-web+proto" } });
  }) as typeof fetch;
}

describe("EdgeTransport (gRPC-web)", () => {
  async function setup(chunks: Uint8Array[]) {
    const kp = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
    const signer = await ed25519SignerFromLibp2pKey(pkcs8.slice(16)); // 32-byte seed
    const calls: { url: string; init: RequestInit }[] = [];
    const t = new EdgeTransport("https://edge.example/", signer, { fetch: fakeFetch(chunks, calls), now: () => 1_700_000_000_000, nonce: () => "00112233445566778899aabb" });
    return { t, calls, kp };
  }

  it("unary: URL, headers, framed body and a proof that verifies over the spec'd bytes", async () => {
    const { t, calls, kp } = await setup([grpcFrame(0, RESP1), trailers("grpc-status: 0\r\n")]);
    const out = await t.unary("epn", "epn_metering", SVC, REQ, { grant: GRANT_BYTES, approvalId: "ap1", version: "3" });
    expect([...out]).toEqual([...RESP1]);
    const { url, init } = calls[0];
    expect(url).toBe(`https://edge.example${METHOD}`);
    const h = init.headers as Record<string, string>;
    expect(h["content-type"]).toBe("application/grpc-web+proto");
    expect(h["epn-approval"]).toBe("ap1");
    expect(h["epn-version"]).toBe("3");
    expect(JSON.parse(Buffer.from(h["epn-grant"], "base64").toString())).toEqual(GRANT);
    expect([...(init.body as Uint8Array)]).toEqual([0, 0, 0, 0, 3, 1, 2, 3]);

    const proof = JSON.parse(Buffer.from(h["epn-proof"], "base64").toString());
    expect(proof.t).toBe(1_700_000_000);
    expect(proof.n).toBe("00112233445566778899aabb");
    // Built independently from call_edge.go's ProofMessage doc comment.
    const expected = ["epn.call.proof.v1", METHOD, "did:epn:gram1", "g1", "1700000000", "00112233445566778899aabb", createHash("sha256").update(REQ).digest("hex")].join("\n");
    const ok = await crypto.subtle.verify("Ed25519", kp.publicKey, Buffer.from(proof.sig, "base64"), te.encode(expected));
    expect(ok).toBe(true);
  });

  it("server stream: several data frames across chunk boundaries, then trailers", async () => {
    const all = new Uint8Array([...grpcFrame(0, RESP1), ...grpcFrame(0, RESP2), ...trailers("grpc-status: 0\r\n")]);
    const { t } = await setup([all.slice(0, 3), all.slice(3, 9), all.slice(9)]);
    const got: number[][] = [];
    for await (const m of t.stream("epn", "epn_metering", SVC, REQ, { grant: GRANT_BYTES })) got.push([...m]);
    expect(got).toEqual([[9, 8], [7]]);
  });

  it("error trailers map to the gRPC code; details-bin gives NEEDS_APPROVAL", async () => {
    const a = await setup([trailers("grpc-status: 7\r\ngrpc-message: not%20your%20gram\r\n")]);
    await expect(a.t.unary("epn", "epn_metering", SVC, REQ, { grant: GRANT_BYTES })).rejects.toMatchObject({ code: "PermissionDenied", grpcCode: 7, message: expect.stringContaining("not your gram") });
    const detail = any("type.googleapis.com/google.rpc.ErrorInfo", errorInfo("NEEDS_APPROVAL", "epn.call", { approval_id: "c9" }));
    const b = await setup([trailers(`grpc-status: 9\r\ngrpc-message: needs approval\r\ngrpc-status-details-bin: ${b64(status(9, "needs approval", [detail]))}\r\n`)]);
    await expect(b.t.unary("epn", "epn_metering", SVC, REQ, { grant: GRANT_BYTES })).rejects.toMatchObject({ approvalId: "c9" });
  });

  it("client/bidi are Unimplemented; a call without a grant is Unauthenticated", async () => {
    const { t } = await setup([]);
    await expect(t.clientStream()).rejects.toMatchObject({ code: "Unimplemented" });
    await expect((async () => { for await (const _ of t.bidi()) void _; })()).rejects.toMatchObject({ code: "Unimplemented" });
    await expect(t.unary("epn", "epn_metering", SVC, REQ)).rejects.toMatchObject({ code: "Unauthenticated" });
  });
});
