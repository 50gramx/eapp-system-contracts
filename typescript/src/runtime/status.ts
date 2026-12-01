// Decoding of google.rpc.Status (the bytes the daemon puts in {"s":...}) and
// the one detail the gram defines: errdetails.ErrorInfo NEEDS_APPROVAL.

import { ContractCallError, type CallErrorExtra, type StatusDetail } from "./transport.js";

const td = new TextDecoder();

export const GRPC_CODE_NAMES = [
  "OK", "Canceled", "Unknown", "InvalidArgument", "DeadlineExceeded", "NotFound", "AlreadyExists",
  "PermissionDenied", "ResourceExhausted", "FailedPrecondition", "Aborted", "OutOfRange",
  "Unimplemented", "Internal", "Unavailable", "DataLoss", "Unauthenticated",
] as const;

interface Field {
  tag: number;
  varint?: number;
  bytes?: Uint8Array;
}

function* fields(buf: Uint8Array): Generator<Field> {
  let i = 0;
  const varint = (): number => {
    let n = 0;
    let shift = 0;
    for (;;) {
      if (i >= buf.length) throw new Error("truncated varint");
      const b = buf[i++];
      n += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return n;
      shift += 7;
    }
  };
  while (i < buf.length) {
    const key = varint();
    const tag = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) yield { tag, varint: varint() };
    else if (wire === 2) {
      const len = varint();
      if (i + len > buf.length) throw new Error("truncated field");
      yield { tag, bytes: buf.subarray(i, i + len) };
      i += len;
    } else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`unsupported wire type ${wire}`);
  }
}

/** Decode google.rpc.Status bytes into a ContractCallError (never throws). */
export function statusToError(bytes: Uint8Array): ContractCallError {
  let code = 2;
  let message = "";
  const details: StatusDetail[] = [];
  try {
    for (const f of fields(bytes)) {
      if (f.tag === 1 && f.varint !== undefined) code = f.varint;
      else if (f.tag === 2 && f.bytes) message = td.decode(f.bytes);
      else if (f.tag === 3 && f.bytes) {
        let typeUrl = "";
        let value: Uint8Array = new Uint8Array(0);
        for (const a of fields(f.bytes)) {
          if (a.tag === 1 && a.bytes) typeUrl = td.decode(a.bytes);
          else if (a.tag === 2 && a.bytes) value = a.bytes;
        }
        details.push({ typeUrl, value });
      }
    }
  } catch {
    return new ContractCallError("Unknown", "the answer's status was unreadable", { grpcCode: 2 });
  }
  return grpcError(code, message, details);
}

/** Build the error for a gRPC code + message (+ optional Status details). */
export function grpcError(code: number, message: string, details: StatusDetail[] = []): ContractCallError {
  const extra: CallErrorExtra = { grpcCode: code, details };
  for (const d of details) {
    if (!d.typeUrl.endsWith("google.rpc.ErrorInfo")) continue;
    let reason = "";
    const metadata: Record<string, string> = {};
    try {
      for (const f of fields(d.value)) {
        if (f.tag === 1 && f.bytes) reason = td.decode(f.bytes);
        else if (f.tag === 3 && f.bytes) {
          let k = "";
          let v = "";
          for (const e of fields(f.bytes)) {
            if (e.tag === 1 && e.bytes) k = td.decode(e.bytes);
            else if (e.tag === 2 && e.bytes) v = td.decode(e.bytes);
          }
          metadata[k] = v;
        }
      }
    } catch {
      continue;
    }
    extra.reason = reason;
    extra.metadata = metadata;
    if (reason === "NEEDS_APPROVAL") extra.approvalId = metadata["approval_id"] ?? "";
    break;
  }
  return new ContractCallError(GRPC_CODE_NAMES[code] ?? `Code${code}`, message, extra);
}
