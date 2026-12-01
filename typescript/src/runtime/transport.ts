// Carrier-independent transport for contract calls. Generated clients depend
// only on this interface; bind a carrier with one object:
//   Libp2pTransport  - /epn/call/1.0.0 and 1.1.0 over libp2p (all four kinds)
//   EdgeTransport    - gRPC-web over HTTPS to an edge (unary + server stream)

export interface CallOptions {
  /** Capability version (sent as epn-version); defaults to the gram's highest. */
  version?: string;
  /** Target gram DID (sent as epn-gram); empty means the grant's / default gram. */
  targetHint?: string;
  /**
   * Caller grant: the UTF-8 JSON of the epn.call.v1 DelegationEnvelope that
   * `epnd key issue` makes (the same bytes the edge takes base64-encoded in the
   * epn-grant header). Omit when the caller is one of the person's own machines.
   */
  grant?: Uint8Array;
  /** Approval the user already gave for this call (sent as epn-approval). */
  approvalId?: string;
  signal?: AbortSignal;
}

export interface Receipt {
  /** Opaque signed receipt bytes, exactly as the gram returned them. */
  raw: Uint8Array;
}

export interface Transport {
  /** One request, one answer. Resolves with the response message bytes. */
  unary(org: string, app: string, code: string, request: Uint8Array, opts?: CallOptions): Promise<Uint8Array>;
  /** One request, a stream of response message bytes. */
  stream(org: string, app: string, code: string, request: Uint8Array, opts?: CallOptions): AsyncIterable<Uint8Array>;
  /** Client streaming: many requests, one answer. Not every carrier has it. */
  clientStream?(org: string, app: string, code: string, requests: AsyncIterable<Uint8Array>, opts?: CallOptions): Promise<Uint8Array>;
  /** Bidirectional streaming: many requests, many answers. Not every carrier has it. */
  bidi?(org: string, app: string, code: string, requests: AsyncIterable<Uint8Array>, opts?: CallOptions): AsyncIterable<Uint8Array>;
  /** Optional: receipt of the most recent completed call on this transport. */
  lastReceipt?(): Receipt | undefined;
}

export interface StatusDetail {
  typeUrl: string;
  value: Uint8Array;
}

export interface CallErrorExtra {
  /** google.rpc.Code number (0-16). */
  grpcCode?: number;
  /** google.rpc.Status details: raw Any messages. */
  details?: StatusDetail[];
  /** errdetails.ErrorInfo.reason, when a detail carries one (e.g. NEEDS_APPROVAL). */
  reason?: string;
  /** errdetails.ErrorInfo.metadata. */
  metadata?: Record<string, string>;
  /** Set when the gram answered NEEDS_APPROVAL: the approval card to resolve, then retry with it. */
  approvalId?: string;
}

/**
 * A failed call. `code` is the gRPC code name ("FailedPrecondition", ...) for
 * a status the gram or edge returned, or a short local tag ("decode", ...).
 */
export class ContractCallError extends Error implements CallErrorExtra {
  grpcCode?: number;
  details?: StatusDetail[];
  reason?: string;
  metadata?: Record<string, string>;
  approvalId?: string;
  constructor(public readonly code: string, message: string, extra: CallErrorExtra = {}) {
    super(`${code}: ${message}`);
    this.name = "ContractCallError";
    Object.assign(this, extra);
  }
  /** True when the call must be approved by a person first. */
  get needsApproval(): boolean {
    return this.reason === "NEEDS_APPROVAL";
  }
}

const PROTO_PREFIX = "community.apps.gramx.fifty.zero.";

/**
 * The full gRPC method path of a door. `code` is "<Service>/<Code>"
 * (e.g. "EAMV11002DiscoverService/EAMC11001"), which the generated clients pass;
 * the path is /community.apps.gramx.fifty.zero.<org>.<app>.<Service>/<Code>.
 * A bare code cannot be turned into a path (the service name is not derivable)
 * and a path that already starts with "/" is used as is.
 */
export function methodPath(org: string, app: string, code: string): string {
  if (code.startsWith("/")) return code;
  if (!code.includes("/")) throw new ContractCallError("InvalidArgument", `door "${code}" needs its service: pass "<Service>/<Code>"`, { grpcCode: 3 });
  return `/${PROTO_PREFIX}${org}.${app}.${code}`;
}

/** Go's []byte JSON encoding: standard base64 with padding. */
export function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
