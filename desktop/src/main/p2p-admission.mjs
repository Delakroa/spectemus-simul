import { randomBytes, timingSafeEqual } from "node:crypto";
import { exact, opaque } from "./direct-guest-protocol.mjs";
import { admissionProofs } from "./p2p-invite.mjs";

const nonce = () => randomBytes(16).toString("base64url");
const packet = (type, fields) =>
  JSON.stringify({ schemaVersion: 1, type, ...fields });
function requireValid(value) {
  if (!value) throw Error("INVALID_ADMISSION");
}

export function validGuestName(name) {
  return (
    typeof name === "string" &&
    name.trim() === name &&
    /^[A-Za-zА-Яа-яЁё0-9_. -]{1,32}$/.test(name) &&
    /[A-Za-zА-Яа-яЁё0-9]/.test(name)
  );
}

function decode(raw, type, keys) {
  requireValid(typeof raw === "string" && raw.length <= 384);
  const message = JSON.parse(raw);
  requireValid(
    exact(message, ["schemaVersion", "type", ...keys]) &&
      message.schemaVersion === 1 &&
      message.type === type &&
      JSON.stringify(message) === raw,
  );
  for (const [key, length] of [
    ["nonce", 16],
    ["proof", 32],
    ["signature", 64],
  ])
    if (keys.includes(key)) requireValid(opaque(message[key], length));
  return message;
}

// Both peers compute the same transcript locally. The channel binding and
// invitation digest never come from the peer's messages.
export function createAdmission({
  invite,
  binding,
  identity,
  name,
  now,
  consume,
}) {
  const host = !!identity;
  requireValid(
    host
      ? identity.summary().hostFingerprint === invite.hostFingerprint
      : validGuestName(name),
  );
  const { hash, proof, verify } = admissionProofs(invite, binding, now);
  let phase = host ? "REQUEST" : "HELLO",
    challenge = host ? nonce() : undefined,
    guestNonce,
    requestId,
    code,
    allowed;
  const request = () => hash("request", challenge, guestNonce, name);
  const decision = (accepted) => hash("decision", requestId, accepted);
  const receipt = () => proof(hash("receipt", requestId, allowed));
  function identify() {
    requestId = request().toString("base64url");
    code = hash("compare", requestId).toString("hex").slice(0, 8).toUpperCase();
  }
  function receive(raw) {
    switch (phase) {
      case "HELLO": {
        const hello = decode(raw, "hello", ["nonce", "signature"]);
        requireValid(verify(hash("hello", hello.nonce), hello.signature));
        challenge = hello.nonce;
        guestNonce = nonce();
        identify();
        phase = "WAITING";
        return packet("request", {
          nonce: guestNonce,
          name,
          proof: proof(request()),
        });
      }
      case "REQUEST": {
        const msg = decode(raw, "request", ["nonce", "name", "proof"]);
        requireValid(validGuestName(msg.name));
        guestNonce = msg.nonce;
        name = msg.name;
        requireValid(
          timingSafeEqual(
            Buffer.from(proof(request())),
            Buffer.from(msg.proof),
          ),
        );
        identify();
        phase = "PENDING";
        return;
      }
      case "WAITING": {
        const msg = decode(raw, "decision", ["accepted", "signature"]);
        requireValid(
          typeof msg.accepted === "boolean" &&
            verify(decision(msg.accepted), msg.signature),
        );
        allowed = msg.accepted;
        phase = allowed ? "ADMITTED" : "DECLINED";
        return packet("receipt", { proof: receipt() });
      }
      case "RECEIPT": {
        const msg = decode(raw, "receipt", ["proof"]);
        requireValid(
          timingSafeEqual(Buffer.from(receipt()), Buffer.from(msg.proof)),
        );
        phase = allowed ? "ADMITTED" : "DECLINED";
        return;
      }
      default:
        requireValid(false);
    }
  }

  function guard(action) {
    if (phase === "FAILED") throw Error("INVALID_ADMISSION");
    try {
      return action();
    } catch {
      phase = "FAILED";
      throw Error("INVALID_ADMISSION");
    }
  }
  const hello = host
    ? packet("hello", {
        nonce: challenge,
        signature: identity.signP2pAdmission(hash("hello", challenge)),
      })
    : undefined;
  return {
    hello,
    receive: (raw) => guard(() => receive(raw)),
    decide(id, accepted) {
      if (
        phase !== "PENDING" ||
        requestId !== id ||
        typeof accepted !== "boolean"
      )
        return;
      return guard(() => {
        const signature = identity.signP2pAdmission(decision(accepted));
        phase = "RECEIPT";
        allowed = accepted;
        requireValid(consume(invite));
        return packet("decision", { accepted, signature });
      });
    },
    snapshot() {
      return {
        phase,
        code,
        requestId: phase === "PENDING" ? requestId : undefined,
        name: host && requestId ? name : undefined,
      };
    },
  };
}
