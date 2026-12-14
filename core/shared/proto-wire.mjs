/** Read-only protobuf primitives shared by the daemon and bundled standalone hooks. */
import fs from 'node:fs';
import path from 'node:path';

export const SAFE_CID_RE = /^[a-zA-Z0-9._-]{4,128}$/;

export function getSafeCid(raw) {
  const cid = typeof raw === 'string' ? raw.trim() : '';
  return SAFE_CID_RE.test(cid) ? path.basename(cid) : '';
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function readUtf8(val) {
  if (!(val instanceof Uint8Array)) return '';
  return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf8');
}

/**
 * Reads a protobuf base-128 varint starting at `offset` in `buf`.
 * Returns `[numberValue, nextOffset]`. Throws `RangeError` on truncation/overflow.
 */
export function readVarintAt(buf, offset = 0) {
  let val = 0n;
  let shift = 0n;
  let i = offset;
  while (i < buf.length && i - offset < 10) {
    const b = buf[i++];
    if (i - offset === 10 && b > 1) throw new RangeError('Invalid 64-bit protobuf varint');
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [Number(val), i];
    shift += 7n;
  }
  throw new RangeError('Truncated protobuf varint');
}

/**
 * Decodes top-level protobuf wire fields into `Map<fieldNo, Array<number | Uint8Array>>`,
 * preserving repeated fields in wire order. WireType 1 (8B) and 5 (4B) payloads are preserved
 * as subarrays when bounds permit (used by usage/subagent/disk-fallback decoders).
 */
export function parsePbMap(buf) {
  const fields = new Map();
  if (!buf) return fields;
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  let i = 0;
  while (i < bytes.length) {
    try {
      const [tag, nextI] = readVarintAt(bytes, i);
      i = nextI;
      if (!tag) break;
      const fn = tag >>> 3;
      const wt = tag & 7;
      if (fn === 0) break;
      let arr = fields.get(fn);
      if (!arr) {
        arr = [];
        fields.set(fn, arr);
      }
      if (wt === 0) {
        const [val, nI] = readVarintAt(bytes, i);
        i = nI;
        arr.push(val);
      } else if (wt === 2) {
        const [len, nI] = readVarintAt(bytes, i);
        i = nI;
        if (len < 0 || i + len > bytes.length) break;
        arr.push(bytes.subarray(i, i + len));
        i += len;
      } else if (wt === 5) {
        if (i + 4 > bytes.length) break;
        arr.push(bytes.subarray(i, i + 4));
        i += 4;
      } else if (wt === 1) {
        if (i + 8 > bytes.length) break;
        arr.push(bytes.subarray(i, i + 8));
        i += 8;
      } else {
        break;
      }
    } catch {
      break;
    }
  }
  return fields;
}

/**
 * Decodes top-level protobuf wire fields into `Map<fieldNo, Array<number | Uint8Array>>`,
 * preserving repeated fields in wire order with strict bounds checks (skipping wt 1/5 values).
 */
export function parseProtoFields(buf) {
  const out = new Map();
  if (!buf) return out;
  const bytes = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  const len = bytes.length;
  let pos = 0;

  const readVarint = () => {
    let result = 0;
    let shift = 0;
    while (pos < len) {
      const b = bytes[pos++];
      result += (b & 0x7f) * Math.pow(2, shift);
      if ((b & 0x80) === 0) return result;
      shift += 7;
      if (shift > 53) {
        while (pos < len && (bytes[pos++] & 0x80) !== 0) {}
        return result;
      }
    }
    return result;
  };

  while (pos < len) {
    const tag = readVarint();
    if (!tag) break;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (wireType === 0) {
      let arr = out.get(fieldNo);
      if (!arr) {
        arr = [];
        out.set(fieldNo, arr);
      }
      arr.push(readVarint());
    } else if (wireType === 1) {
      if (pos + 8 > len) break;
      pos += 8;
    } else if (wireType === 2) {
      const subLen = readVarint();
      if (subLen < 0 || pos + subLen > len) break;
      let arr = out.get(fieldNo);
      if (!arr) {
        arr = [];
        out.set(fieldNo, arr);
      }
      arr.push(bytes.subarray(pos, pos + subLen));
      pos += subLen;
    } else if (wireType === 5) {
      if (pos + 4 > len) break;
      pos += 4;
    } else {
      break;
    }
  }
  return out;
}

/**
 * Decodes top-level protobuf wire fields keeping the last occurrence per field number
 * (`Map<fieldNo, number | Uint8Array>`), matching standard scalar proto semantics.
 */
export function parseProtoFieldsLast(buf) {
  const out = new Map();
  for (const [fieldNo, vals] of parseProtoFields(buf).entries()) {
    if (vals.length > 0) out.set(fieldNo, vals[vals.length - 1]);
  }
  return out;
}

export function asBytes(value) {
  return value instanceof Uint8Array
    ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : Buffer.alloc(0);
}
