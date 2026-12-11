import {
  connectDirectGuest,
  canRestoreDirectGuest,
} from "./direct-guest-client.mjs";
import {
  parseDirectInvitation,
  MAX_DIRECT_INVITE_LENGTH,
} from "./direct-invite.mjs";

export const DIRECT_GUEST_ARG = "--direct-guest";
const BACKOFF = [500, 1500, 3500];
const HEARTBEAT = 20_000;
const ERROR_CODES = new Set([
  "DIRECT_INVITE_INVALID",
  "DIRECT_INVITE_EXPIRED",
  "DIRECT_INVITE_NOT_YET_VALID",
  "DIRECT_INVITE_UNAVAILABLE",
  "DIRECT_ROOM_FULL",
  "DIRECT_ROOM_UNAVAILABLE",
  "DIRECT_SESSION_UNAVAILABLE",
  "DIRECT_SESSION_EXPIRED",
  "DIRECT_RATE_LIMITED",
  "DIRECT_CONNECTION_UNTRUSTED",
  "DIRECT_PEER_KEY_MISMATCH",
  "DIRECT_PROTOCOL_INVALID",
]);
function codeFor(error) {
  return ERROR_CODES.has(error?.code) ? error.code : "DIRECT_CONNECTION_FAILED";
}

// Scope: one isolated guest window, one pending or joined room, no persisted secrets.
export function createDirectGuestEntry({
  publish,
  parse = parseDirectInvitation,
  connect = connectDirectGuest,
  schedule = setTimeout,
  cancelTimer = clearTimeout,
}) {
  let state = Object.freeze({ phase: "idle" });
  let pending,
    session,
    abort,
    timer,
    unwatch,
    disposed = false;
  const update = (phase, fields) => {
    if (disposed) return;
    state = Object.freeze({ phase, ...fields });
    try {
      publish(state);
    } catch {
      /* Window may have disappeared. */
    }
  };
  const stopMonitoring = () => {
    if (timer !== undefined) cancelTimer(timer);
    timer = undefined;
    unwatch?.();
    unwatch = undefined;
  };
  const cleanup = () => {
    stopMonitoring();
    const operation = abort;
    abort = undefined;
    operation?.abort();
    session?.close();
    session = undefined;
    pending = undefined;
  };
  const fail = (error) => {
    cleanup();
    update("failed", { code: codeFor(error) });
  };
  const isCurrent = (operation) => !disposed && abort === operation;
  const recover = (operation, attempt = 0) => {
    if (!isCurrent(operation)) return;
    stopMonitoring();
    update("reconnecting", { attempt: attempt + 1 });
    timer = schedule(async () => {
      if (!isCurrent(operation)) return;
      try {
        await session.restoreAccess();
        if (isCurrent(operation)) monitor(operation);
      } catch (error) {
        if (!isCurrent(operation)) return;
        if (!canRestoreDirectGuest(error)) fail(error);
        else if (attempt + 1 < BACKOFF.length) recover(operation, attempt + 1);
        else update("offline", { code: codeFor(error) });
      }
    }, BACKOFF[attempt]);
  };
  const monitor = (operation) => {
    if (!isCurrent(operation)) return;
    const { roomId, expiresAt } = session.summary();
    try {
      unwatch = session.watchDisconnect(() => recover(operation));
    } catch {
      recover(operation);
      return;
    }
    update("connected", { roomId, expiresAt });
    timer = schedule(async () => {
      if (!isCurrent(operation)) return;
      stopMonitoring();
      try {
        await session.checkAccess();
        if (isCurrent(operation)) monitor(operation);
      } catch (error) {
        if (!isCurrent(operation)) return;
        if (canRestoreDirectGuest(error)) recover(operation);
        else fail(error);
      }
    }, HEARTBEAT);
  };
  return Object.freeze({
    snapshot: () => state,
    preview(link) {
      if (disposed || !["idle", "confirm", "failed"].includes(state.phase))
        return;
      pending = undefined;
      try {
        if (typeof link !== "string" || link.length > MAX_DIRECT_INVITE_LENGTH)
          throw Object.assign(new Error(), { code: "DIRECT_INVITE_INVALID" });
        pending = parse(link.trim());
        const { roomId, hostFingerprint } = pending.summary();
        update("confirm", { roomId, hostFingerprint });
      } catch (error) {
        fail(error);
      }
    },
    async join(fingerprint) {
      if (
        disposed ||
        state.phase !== "confirm" ||
        !pending ||
        fingerprint !== state.hostFingerprint
      )
        return;
      const invitation = pending;
      pending = undefined;
      const operation = new AbortController();
      abort = operation;
      update("connecting");
      try {
        const joined = await connect(invitation, { signal: operation.signal });
        if (!isCurrent(operation)) {
          joined.close();
          return;
        }
        session = joined;
        monitor(operation);
      } catch (error) {
        if (isCurrent(operation)) fail(error);
      }
    },
    retry() {
      if (state.phase === "offline" && abort) recover(abort);
    },
    reset() {
      cleanup();
      update("idle");
    },
    dispose() {
      disposed = true;
      cleanup();
    },
  });
}
