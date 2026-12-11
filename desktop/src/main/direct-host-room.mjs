import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { performance } from "node:perf_hooks";
import {
  isGlobalAddress,
  isPrivateGateway,
  canonicalAddress,
} from "./direct-address.mjs";
import { DEFAULT_DIRECT_INVITE_TTL_SECONDS } from "./direct-invite.mjs";
import { exact, opaque } from "./direct-guest-protocol.mjs";
import { createDirectGuestServer } from "./direct-guest-server.mjs";

const ROOM_SECONDS = 3600;
const DEFAULT_PORT = 9443;
export function directBindCandidates(interfaces = networkInterfaces()) {
  return [
    ...new Set(
      Object.values(interfaces)
        .flat()
        .filter(
          (entry) =>
            entry &&
            !entry.internal &&
            (isPrivateGateway(entry.address) || isGlobalAddress(entry.address)),
        )
        .map(({ address }) => canonicalAddress(address)),
    ),
  ].sort();
}

function configFor(value, candidates) {
  if (
    !exact(value, ["bind", "port", "publicAddress", "publicPort"]) ||
    typeof value.bind !== "string" ||
    value.bind.length > 45 ||
    typeof value.publicAddress !== "string" ||
    value.publicAddress.length > 45 ||
    ![value.port, value.publicPort].every(
      (port) => Number.isSafeInteger(port) && port > 0 && port <= 65535,
    )
  )
    return;
  const bind = canonicalAddress(value.bind);
  const address = canonicalAddress(value.publicAddress);
  if (
    !candidates.includes(bind) ||
    !isGlobalAddress(address) ||
    isIP(bind) !== isIP(address) ||
    (!isPrivateGateway(bind) &&
      (bind !== address || value.port !== value.publicPort))
  )
    return;
  return {
    bind,
    port: value.port,
    endpoint: { address, port: value.publicPort },
  };
}

function roomClock(wall, monotonic) {
  const start = wall();
  const ticks = monotonic();
  let latest = start;
  return () => {
    const time = wall();
    const elapsed = Math.floor(monotonic() - ticks);
    if (!Number.isSafeInteger(time) || !Number.isSafeInteger(elapsed))
      throw new Error();
    latest = Math.max(latest, time, start + elapsed);
    return latest;
  };
}

async function listen(server, options, signal) {
  signal.throwIfAborted();
  server.listen({
    host: options.bind,
    port: options.port,
    signal,
    ...(isIP(options.bind) === 6 ? { ipv6Only: true } : {}),
  });
  await once(server, "listening", { signal });
}

export function createDirectHostRoom({
  loadIdentity,
  makeCertificate,
  writeClipboard,
  publish,
  interfaces = networkInterfaces,
  now = Date.now,
  monotonic = () => performance.now(),
  createTransport = createDirectGuestServer,
  bindServer = listen,
}) {
  let state = Object.freeze({ phase: "idle" });
  let operation,
    room,
    stopping,
    disposed = false;
  const candidates = () => {
    try {
      return directBindCandidates(interfaces());
    } catch {
      return [];
    }
  };
  const update = (phase, fields) => {
    if (disposed) return;
    state = Object.freeze({ phase, ...fields });
    try {
      publish(state);
    } catch {
      /* Window can close while bringing up the room. */
    }
  };
  const active = (code) =>
    update("active", {
      expiresAt: room.expiresAt,
      hostFingerprint: room.hostFingerprint,
      code,
      invitations: Object.freeze(
        [...room.invitations].map(([inviteId, entry]) =>
          Object.freeze({
            inviteId,
            expiresAt: entry.expiresAt,
            revoked: entry.revoked,
          }),
        ),
      ),
    });
  const issue = (current) => {
    const issuedAt = current.now();
    const remaining = current.expiresAt - Math.floor(issuedAt / 1000);
    if (
      remaining <= 0 ||
      !current.server.listening ||
      !candidates().includes(current.config.bind)
    )
      throw new Error();
    const issued = current.identity.createInvitation(
      {
        roomId: current.roomId,
        endpoint: current.config.endpoint,
        tlsCertificate: current.certificate,
        lifetimeSeconds: Math.min(DEFAULT_DIRECT_INVITE_TTL_SECONDS, remaining),
      },
      { now: () => issuedAt },
    );
    current.transport.registerInvitation(issued);
    const { inviteId, expiresAt } = issued.summary();
    current.invitations.set(inviteId, { issued, expiresAt, revoked: false });
  };
  const stop = () => {
    if (stopping) return stopping;
    const pending = operation;
    const previous = room;
    pending?.controller.abort();
    room = undefined;
    if (pending || previous) update("closing");
    stopping = Promise.resolve()
      .then(async () => {
        if (previous) await previous.transport.close();
        await pending?.promise;
      })
      .finally(() => {
        stopping = undefined;
        update("idle");
      });
    return stopping;
  };
  return Object.freeze({
    settings: () => ({
      candidates: candidates().map((address) => ({
        address,
        needsPublicAddress: isPrivateGateway(address),
      })),
      defaultPort: DEFAULT_PORT,
    }),
    snapshot: () => state,
    start(value) {
      if (disposed || operation || room || stopping) return;
      const config = configFor(value, candidates());
      if (!config) {
        update("idle", { code: "DIRECT_HOST_NETWORK_INVALID" });
        return;
      }
      const controller = new AbortController();
      const { signal } = controller;
      const ticket = { controller };
      operation = ticket;
      update("starting");
      ticket.promise = Promise.resolve().then(async () => {
        let transport,
          material,
          code = "DIRECT_HOST_STORAGE_FAILED";
        try {
          signal.throwIfAborted();
          const identity = await loadIdentity();
          signal.throwIfAborted();
          const { hostFingerprint } = identity.summary();
          code = "DIRECT_HOST_CERTIFICATE_FAILED";
          material = await makeCertificate(signal);
          signal.throwIfAborted();
          const roomId = randomBytes(16).toString("base64url");
          const currentTime = roomClock(now, monotonic);
          const expiresAt = Math.floor(currentTime() / 1000) + ROOM_SECONDS;
          if (material.certificate.validToDate.getTime() < expiresAt * 1000)
            throw new Error();
          transport = createTransport({
            tls: { pfx: material.pfx, passphrase: material.passphrase },
            room: { roomId, hostFingerprint, expiresAt, now: currentTime },
          });
          material.pfx.fill(0);
          const server = transport.getServerForNativeTransport();
          code = "DIRECT_HOST_NETWORK_INVALID";
          if (!candidates().includes(config.bind)) throw new Error();
          code = "DIRECT_HOST_LISTEN_FAILED";
          await bindServer(server, config, signal);
          signal.throwIfAborted();
          const current = {
            roomId,
            hostFingerprint,
            expiresAt,
            transport,
            server,
            identity,
            config,
            now: currentTime,
            certificate: material.certificate,
            invitations: new Map(),
          };
          code = "DIRECT_HOST_INVITE_FAILED";
          issue(current);
          server.once("close", () => {
            if (room === current) {
              room = undefined;
              current.invitations.clear();
              update("idle", { code: "DIRECT_HOST_ROOM_CLOSED" });
            }
          });
          server.once("error", () => {
            if (room === current) void stop();
          });
          room = current;
          active();
        } catch (error) {
          await transport?.close();
          if (!signal.aborted)
            update("idle", {
              code:
                code === "DIRECT_HOST_LISTEN_FAILED" &&
                error?.code === "EADDRINUSE"
                  ? "DIRECT_HOST_PORT_IN_USE"
                  : code,
            });
        } finally {
          material?.pfx.fill(0);
          if (operation === ticket) operation = undefined;
        }
      });
      return ticket.promise;
    },
    issue() {
      if (!room || stopping || disposed) return;
      try {
        issue(room);
        active();
      } catch {
        active("DIRECT_HOST_INVITE_FAILED");
      }
    },
    copy(kind, id) {
      if (!room || stopping || disposed) return;
      try {
        if (kind === "fingerprint" && id === undefined)
          writeClipboard(room.hostFingerprint);
        else if (kind === "link" && opaque(id, 16)) {
          const entry = room.invitations.get(id);
          if (!entry?.issued || entry.expiresAt * 1000 <= room.now()) {
            active("DIRECT_HOST_INVITE_UNAVAILABLE");
            return;
          }
          writeClipboard(entry.issued.getLinkForSharing());
        } else return;
        active(
          kind === "fingerprint"
            ? "DIRECT_HOST_FINGERPRINT_COPIED"
            : "DIRECT_HOST_LINK_COPIED",
        );
      } catch {
        active("DIRECT_HOST_CLIPBOARD_FAILED");
      }
    },
    revoke(id) {
      if (!room || stopping || disposed || !opaque(id, 16)) return;
      const entry = room.invitations.get(id);
      if (!entry) return;
      room.transport.revokeInvitation(id);
      entry.issued = undefined;
      entry.revoked = true;
      active("DIRECT_HOST_INVITE_REVOKED");
    },
    stop,
    dispose() {
      disposed = true;
      return stop();
    },
  });
}
