// Ordered data channel 44. Ordered sequence across movies in v4, no file metadata.
// Admission and discovery version, not the binary packet layout. v7
// selects VP9/Opus for buffered movies; v6 clients require VP8/Opus.
export const ROOM_MEDIA_VERSION = 7;
export const MEDIA_WINDOW = 12;
export const MAX_PAYLOAD = 48 * 1024;
export const WINDOW_MS = 30_000;
export const WINDOW_BYTES = 3 * 1024 * 1024;
export const WINDOW_PARTS = 192;
export const MAX_PARTS = 120 * WINDOW_PARTS;
export const DATA = 1,
  END = 2,
  DEMO = 4,
  ACK = 3;
const HEADER = 8,
  VERSION = 3;

function valid(kind, seq, payload, version) {
  if (version !== VERSION && version !== 4) return false;
  const limit = version === 4 ? 0xffffffff : MAX_PARTS;
  const n = payload.byteLength;
  return (
    Number.isInteger(seq) &&
    seq >= 0 &&
    seq <= limit &&
    (kind === DATA || (version === 4 && kind === DEMO)
      ? seq < limit && n >= 1 && n <= MAX_PAYLOAD
      : kind === ACK
        ? n === 4 && validDisplayed(seq, readCount(payload), version)
        : kind === END && seq > 0 && n === 0)
  );
}
function readCount(payload) {
  return new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0);
}
function validDisplayed(seq, count, version) {
  return (
    Number.isInteger(count) &&
    count >= 0 &&
    count <= Math.min(seq + 1, version === 4 ? 0xffffffff : MAX_PARTS)
  );
}
export function receipt(seq, displayed, version = VERSION) {
  if (!validDisplayed(seq, displayed, version)) throw Error("BAD_MEDIA");
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, displayed);
  return packet(ACK, seq, payload, version);
}
export function packet(
  kind,
  seq,
  payload = new Uint8Array(kind === ACK ? 4 : 0),
  version = VERSION,
) {
  if (!(payload instanceof Uint8Array) || !valid(kind, seq, payload, version))
    throw Error("BAD_MEDIA");
  const bytes = new Uint8Array(HEADER + payload.byteLength);
  bytes.set([0x53, 0x56, version, kind]);
  new DataView(bytes.buffer).setUint32(4, seq);
  bytes.set(payload, HEADER);
  return bytes;
}
export function readPacket(bytes, version = VERSION) {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength < HEADER ||
    bytes.byteLength > HEADER + MAX_PAYLOAD ||
    bytes[0] !== 0x53 ||
    bytes[1] !== 0x56 ||
    bytes[2] !== version
  )
    return null;
  const kind = bytes[3],
    seq = new DataView(bytes.buffer, bytes.byteOffset, HEADER).getUint32(4);
  const payload = bytes.subarray(HEADER);
  if (!valid(kind, seq, payload, version)) return null;
  return {
    kind,
    seq,
    payload,
    displayed: kind === ACK ? readCount(payload) : undefined,
  };
}
