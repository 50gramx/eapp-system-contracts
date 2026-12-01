// Carrier-independent transport for contract calls. Generated clients depend
// only on this interface; bind a carrier (libp2p today) with one object.

export interface CallOptions {
  /** Capability version; defaults to the carrier's choice (latest). */
  version?: string;
  /** Where to run it: a gram, a gramx, a region or empty for "anywhere". */
  targetHint?: string;
  /** Caller grant (signed delegation) as the carrier encodes it. */
  grant?: Uint8Array;
  /** Approval the user already gave for this call, if any. */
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
  /** Optional: receipt of the most recent completed call on this transport. */
  lastReceipt?(): Receipt | undefined;
}

export class ContractCallError extends Error {
  constructor(public readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "ContractCallError";
  }
}
