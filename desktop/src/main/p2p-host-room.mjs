import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { createAdmission } from "./p2p-admission.mjs";
import { ROOM_MEDIA_VERSION } from "./p2p-video-packet.mjs";
import {
  P2P_TTL_SECONDS,
  parseP2pInvitation,
  sameP2pInvitation,
  p2pDiscovery,
} from "./p2p-invite.mjs";

// Keep the ordinary desktop startup independent from the optional QR renderer.
const require = createRequire(import.meta.url);

export function createP2pHostRoom({
  together = false,
  loadIdentity,
  writeClipboard,
  publish = () => {},
  wall = Date.now,
  monotonic = () => performance.now(),
}) {
  let phase = "idle",
    room,
    current,
    generation = 0,
    timer,
    disposed = false;
  let last = wall(),
    tick = Math.floor(monotonic());
  function now() {
    const next = Math.floor(monotonic());
    last = Math.max(wall(), last + Math.max(0, next - tick));
    tick = next;
    return last;
  }
  function state() {
    return Object.freeze({
      phase,
      hostFingerprint: room?.fingerprint,
      inviteId: current?.info.inviteId,
      secondsLeft: current
        ? Math.max(0, current.info.expiresAt - Math.floor(now() / 1000))
        : 0,
      roomSecondsLeft:
        phase === "used" && !together
          ? Math.max(0, room.endsAt - Math.floor(now() / 1000))
          : 0,
    });
  }
  function update(next) {
    phase = next;
    if (disposed) return;
    try {
      publish(state());
    } catch {
      // The window can disappear while safeStorage is loading or the timer fires.
      disposed = true;
      clear("idle");
    }
  }
  function clear(next) {
    generation++;
    current = room = undefined;
    clearInterval(timer);
    update(next);
  }
  function refresh() {
    if (!room) return;
    const time = now();
    if (time >= room.endsAt * 1000) clear("closed");
    else if (current && time >= current.info.expiresAt * 1000) {
      current = undefined;
      update("expired");
    }
  }
  function matches(id) {
    refresh();
    return !!current && current.info.inviteId === id;
  }
  function mint() {
    const issuedAt = Math.floor(now() / 1000);
    if (issuedAt >= room.endsAt) return clear("closed");
    const link = room.identity.createP2pInvitation({
      roomId: room.id,
      ...(together ? { mediaVersion: ROOM_MEDIA_VERSION } : {}),
      issuedAt,
      expiresAt: Math.min(room.endsAt, issuedAt + P2P_TTL_SECONDS),
    });
    const info = parseP2pInvitation(link, {
      now,
      expectedHostFingerprint: room.fingerprint,
    });
    current = { link, info };
    update("ready");
  }
  async function start() {
    if (disposed || room || phase === "creating") return;
    const attempt = ++generation;
    update("creating");
    if (attempt !== generation) return;
    try {
      const identity = await loadIdentity();
      if (attempt !== generation) return;
      room = {
        identity,
        id: randomBytes(16).toString("base64url"),
        fingerprint: identity.summary().hostFingerprint,
        endsAt: together ? Infinity : Math.floor(now() / 1000) + 3600,
      };
      mint();
      if (attempt !== generation) return;
      timer = setInterval(() => {
        refresh();
        if (current) update("ready");
        else if (phase === "used") update("used");
      }, 1000);
      timer.unref();
    } catch {
      if (attempt === generation) clear("failed");
    }
  }
  return {
    start,
    snapshot() {
      refresh();
      return state();
    },
    issue(id) {
      refresh();
      if (!room || phase === "used" || id !== current?.info.inviteId) return;
      try {
        mint();
      } catch {
        clear("failed");
      }
    },
    copy(id) {
      if (!matches(id)) return false;
      try {
        writeClipboard(current.link);
        return true;
      } catch {
        return false;
      }
    },
    qr(id) {
      if (!matches(id)) return;
      try {
        const { modules } = require("qrcode").create(current.link, {
          errorCorrectionLevel: "M",
        });
        return { size: modules.size, pixels: Uint8Array.from(modules.data) };
      } catch {
        return;
      }
    },
    revoke(id) {
      if (!matches(id)) return;
      current = undefined;
      update("revoked");
    },
    // Main-only. The admission instance is bound to this exact active link.
    bind(id, binding) {
      if (!matches(id)) throw Error("INACTIVE");
      return createAdmission({
        invite: current.info,
        identity: room.identity,
        binding,
        now,
        consume: this.consume,
      });
    },
    discovery(id) {
      if (matches(id)) return p2pDiscovery(current.info, now);
    },
    consume(confirmed) {
      refresh();
      if (!current || !sameP2pInvitation(current.info, confirmed)) return false;
      current = undefined;
      if (together) clearInterval(timer);
      update("used");
      return true;
    },
    stop() {
      clear("idle");
    },
    dispose() {
      disposed = true;
      clear("idle");
    },
  };
}
