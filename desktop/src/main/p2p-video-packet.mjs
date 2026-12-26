// Ordered data channel 44. One stream per admitted connection, no file metadata.
export const MAX_PAYLOAD = 48 * 1024;
export const WINDOW_MS = 30_000;
export const WINDOW_BYTES = 3 * 1024 * 1024;
export const WINDOW_PARTS = 192;
export const MAX_PARTS = 120 * WINDOW_PARTS;
export const DATA = 1,
  END = 2,
  ACK = 3;
const HEADER = 8;

function valid(kind, seq, n) {
  return (
    Number.isInteger(seq) &&
    seq >= 0 &&
    seq <= MAX_PARTS &&
    (kind === DATA
      ? seq < MAX_PARTS && n >= 1 && n <= MAX_PAYLOAD
      : (kind === ACK || (kind === END && seq > 0)) && n === 0)
  );
}
export function packet(kind, seq, payload = new Uint8Array()) {
  if (!(payload instanceof Uint8Array) || !valid(kind, seq, payload.byteLength))
    throw Error("BAD_MEDIA");
  const bytes = new Uint8Array(HEADER + payload.byteLength);
  bytes.set([0x53, 0x56, 2, kind]);
  new DataView(bytes.buffer).setUint32(4, seq);
  bytes.set(payload, HEADER);
  return bytes;
}
export function readPacket(bytes) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength < HEADER ||
    bytes.byteLength > HEADER + MAX_PAYLOAD ||
    bytes[0] !== 0x53 ||
    bytes[1] !== 0x56 ||
    bytes[2] !== 2
  )
    return null;
  const kind = bytes[3],
    seq = new DataView(bytes.buffer, bytes.byteOffset, HEADER).getUint32(4);
  if (!valid(kind, seq, bytes.byteLength - HEADER)) return null;
  return { kind, seq, payload: bytes.subarray(HEADER) };
}
