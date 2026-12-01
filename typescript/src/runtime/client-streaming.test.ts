import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import type { Transport } from "./transport.js";
import { createEpnEpnPeersClient } from "../clients/epn_epn_peers.js";
import { EAMV7100Schema, EAMV7101Schema } from "../gen/community/apps/gramx/fifty/zero/epn/epn_peers/entities_pb.js";

async function* of<T>(...xs: T[]): AsyncIterable<T> {
  for (const x of xs) yield x;
}

describe("generated client-streaming and bidirectional methods", () => {
  it("client-stream encodes each request and decodes the one answer", async () => {
    const seen: Uint8Array[] = [];
    const t: Transport = {
      unary: async () => new Uint8Array(),
      stream: async function* () {},
      clientStream: async (_o, _a, code, reqs) => {
        expect(code).toBe("EAMV7101DiscoverService/EAMC7101");
        for await (const r of reqs) seen.push(r);
        return toBinary(EAMV7101Schema, create(EAMV7101Schema, {}));
      },
    };
    const c = createEpnEpnPeersClient(t);
    const res = await c.EAMC7101(of({}, {}));
    expect(seen).toHaveLength(2);
    expect(fromBinary(EAMV7100Schema, seen[0])).toBeDefined();
    expect(res).toBeDefined();
  });

  it("throws a clear error when the transport has no clientStream", async () => {
    const t: Transport = { unary: async () => new Uint8Array(), stream: async function* () {} };
    const c = createEpnEpnPeersClient(t);
    await expect(c.EAMC7101(of({}))).rejects.toMatchObject({ code: "Unimplemented" });
    await expect(c.EAMC7101(of({}))).rejects.toThrow(/clientStream/);
  });
});
