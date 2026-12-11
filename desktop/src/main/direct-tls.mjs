import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import { performance } from "node:perf_hooks";
import { connect as connectTls } from "node:tls";

import {
  DirectInvitationError,
  DIRECT_TLS_SERVER_NAME,
  isVerifiedDirectInvitation,
} from "./direct-invite.mjs";

export const DEFAULT_DIRECT_CONNECT_TIMEOUT_MS = 5000;
export const MAX_DIRECT_CONNECT_TIMEOUT_MS = 10000;
const CONSTRUCTION_TOKEN = Symbol("authenticated native connection");

const MESSAGES = Object.freeze({
  DIRECT_CONNECTION_INVALID_INPUT:
    "Параметры прямого подключения недействительны.",
  DIRECT_CONNECTION_ABORTED: "Подключение отменено.",
  DIRECT_CONNECTION_TIMEOUT:
    "Хост не ответил вовремя. Попробуйте подключиться снова.",
  DIRECT_CONNECTION_FAILED:
    "Не удалось установить защищённое соединение с хостом.",
  DIRECT_CONNECTION_UNTRUSTED:
    "Подлинность соединения не подтверждена. Подключение отклонено.",
  DIRECT_CONNECTION_CLOSED: "Соединение с хостом закрыто.",
  DIRECT_SESSION_EXPIRED: "Срок действия гостевой сессии истёк.",
});

export class DirectConnectionError extends Error {
  constructor(code = "DIRECT_CONNECTION_FAILED") {
    const safeCode = Object.hasOwn(MESSAGES, code)
      ? code
      : "DIRECT_CONNECTION_FAILED";
    super(MESSAGES[safeCode]);
    this.name = "DirectConnectionError";
    this.code = safeCode;
  }
}

function safeError(error) {
  try {
    if (error instanceof DirectInvitationError)
      return new DirectInvitationError(error.code);
    if (error instanceof DirectConnectionError)
      return new DirectConnectionError(error.code);
  } catch {
    /* a malformed error must not break an event callback */
  }
  return new DirectConnectionError();
}

function closedRecord(value, allowed) {
  if (
    !value ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new DirectConnectionError("DIRECT_CONNECTION_INVALID_INPUT");
}

function destroy(socket) {
  // Error/abort callbacks must not throw, including during cleanup.
  try {
    socket?.destroy();
  } catch {
    /* no native error or secret leaves cleanup */
  }
}

class DirectConnection {
  #socket;
  #target;
  #peerKey;
  #now;
  #state;
  #cleanup;
  constructor(token, socket, target, peerKey, now, state, cleanup) {
    if (token !== CONSTRUCTION_TOKEN)
      throw new DirectConnectionError("DIRECT_CONNECTION_INVALID_INPUT");
    this.#socket = socket;
    this.#target = target;
    this.#peerKey = peerKey;
    this.#now = now;
    this.#state = state;
    this.#cleanup = cleanup;
    Object.freeze(this);
  }
  #assertOpen() {
    if (
      this.#state.closed ||
      this.#socket.destroyed ||
      this.#socket.readableEnded ||
      this.#socket.writableEnded
    ) {
      this.close();
      throw new DirectConnectionError("DIRECT_CONNECTION_CLOSED");
    }
  }
  getSocketForNativeTransport() {
    this.#assertOpen();
    return this.#socket;
  }
  getCredentialForNativeTransport() {
    this.#assertOpen();
    try {
      if (!this.#target.credential)
        throw new DirectConnectionError("DIRECT_CONNECTION_INVALID_INPUT");
      return this.#target.credential(this.#peerKey, this.#now);
    } catch (error) {
      this.close();
      throw safeError(error);
    }
  }
  createSessionDialForNativeTransport(expiresAt, options, dependencies) {
    this.#assertOpen();
    if (!this.#target.credential)
      throw new DirectConnectionError("DIRECT_CONNECTION_INVALID_INPUT");
    const now = this.#now;
    const remaining = expiresAt * 1000 - now();
    if (
      !Number.isSafeInteger(remaining) ||
      remaining <= 0 ||
      remaining > (4 * 3600 + 30) * 1000
    )
      throw new DirectConnectionError("DIRECT_CONNECTION_INVALID_INPUT");
    const deadline = performance.now() + remaining;
    const pin = peerPin(this.#peerKey);
    const target = {
      endpoint: this.#target.endpoint,
      certificate: this.#target.certificate,
      summary: this.#target.summary,
      assertActive() {
        const time = now();
        if (
          !Number.isSafeInteger(time) ||
          time >= expiresAt * 1000 ||
          performance.now() >= deadline
        )
          throw new DirectConnectionError("DIRECT_SESSION_EXPIRED");
      },
      confirmPeer(key) {
        if (!timingSafeEqual(peerPin(key), pin))
          throw new DirectConnectionError("DIRECT_CONNECTION_UNTRUSTED");
      },
    };
    return Object.freeze({
      assertActive: target.assertActive,
      dial: () =>
        openDirectConnection(target, { ...options, now }, dependencies),
    });
  }
  close() {
    this.#state.closed = true;
    this.#cleanup();
    destroy(this.#socket);
  }
  summary() {
    const { roomId, hostFingerprint } = this.#target.summary;
    return Object.freeze({
      roomId,
      hostFingerprint,
      protocol: "TLSv1.3",
      alpn: "http/1.1",
      closed:
        this.#state.closed ||
        this.#socket.destroyed ||
        this.#socket.readableEnded ||
        this.#socket.writableEnded,
    });
  }
  toJSON() {
    return this.summary();
  }
}

function peerPin(key) {
  return createHash("sha256")
    .update(key.export({ type: "spki", format: "der" }))
    .digest();
}

// Main-only. Dependencies are injectable for tests, never IPC/renderer options.
export async function connectDirectPeer(
  invitation,
  options = {},
  dependencies = {},
) {
  if (!isVerifiedDirectInvitation(invitation))
    throw new DirectConnectionError("DIRECT_CONNECTION_INVALID_INPUT");
  const { roomId, hostFingerprint } = invitation.summary();
  const credential = (key, now) =>
    invitation.getCredentialForPeerKey(key, { now });
  return openDirectConnection(
    {
      endpoint: invitation.getEndpoint(),
      certificate: invitation.getTrustedCertificate(),
      summary: { roomId, hostFingerprint },
      credential,
      assertActive: (now) => invitation.assertActive({ now }),
      confirmPeer: credential,
    },
    options,
    dependencies,
  );
}

async function openDirectConnection(target, options, dependencies) {
  let signal, timeoutMs, now, dial;
  try {
    closedRecord(options, ["signal", "timeoutMs", "now"]);
    closedRecord(dependencies, ["connectTls"]);
    signal = options.signal;
    timeoutMs =
      options.timeoutMs === undefined
        ? DEFAULT_DIRECT_CONNECT_TIMEOUT_MS
        : options.timeoutMs;
    now = options.now === undefined ? Date.now : options.now;
    dial =
      dependencies.connectTls === undefined
        ? connectTls
        : dependencies.connectTls;
    if (
      (signal !== undefined && !(signal instanceof AbortSignal)) ||
      typeof dial !== "function" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 ||
      timeoutMs > MAX_DIRECT_CONNECT_TIMEOUT_MS
    )
      throw new DirectConnectionError("DIRECT_CONNECTION_INVALID_INPUT");
    if (signal?.aborted)
      throw new DirectConnectionError("DIRECT_CONNECTION_ABORTED");
    target.assertActive(now);
    if (signal?.aborted)
      throw new DirectConnectionError("DIRECT_CONNECTION_ABORTED");
  } catch (error) {
    throw safeError(error);
  }

  return new Promise((resolve, reject) => {
    let socket,
      timer,
      settled = false;
    const state = { closed: false };
    const started = performance.now();
    const clearPending = () => {
      clearTimeout(timer);
      try {
        socket?.off("secureConnect", onSecure);
      } catch {
        /* malformed test factory */
      }
    };
    const clearAbort = () => {
      try {
        signal?.removeEventListener("abort", onAbort);
      } catch {
        /* cleanup never breaks a terminal callback */
      }
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      state.closed = true;
      clearPending();
      clearAbort();
      destroy(socket);
      reject(safeError(error));
    };
    const onAbort = () => {
      if (!settled)
        fail(new DirectConnectionError("DIRECT_CONNECTION_ABORTED"));
      else {
        state.closed = true;
        clearAbort();
        destroy(socket);
      }
    };
    const onError = () => {
      if (!settled)
        fail(
          new DirectConnectionError(
            !target.credential && socket?.authorizationError
              ? "DIRECT_CONNECTION_UNTRUSTED"
              : "DIRECT_CONNECTION_FAILED",
          ),
        );
      else {
        state.closed = true;
        clearAbort();
        destroy(socket);
      }
    };
    const onClose = () => {
      state.closed = true;
      clearPending();
      clearAbort();
      if (!settled) fail(new DirectConnectionError());
    };
    const onSecure = () => {
      if (settled) return;
      try {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        if (performance.now() - started >= timeoutMs) {
          fail(new DirectConnectionError("DIRECT_CONNECTION_TIMEOUT"));
          return;
        }
        if (
          socket.destroyed ||
          socket.authorized !== true ||
          socket.getProtocol() !== "TLSv1.3" ||
          socket.alpnProtocol !== "http/1.1"
        )
          throw new DirectConnectionError("DIRECT_CONNECTION_UNTRUSTED");
        const peer = socket.getPeerX509Certificate();
        if (!(peer instanceof X509Certificate))
          throw new DirectConnectionError("DIRECT_CONNECTION_UNTRUSTED");
        // Actual peer key only, after the strict TLS handshake. No application write here.
        if (!target.credential) target.assertActive(now);
        target.confirmPeer(peer.publicKey, now);
        if (settled) return;
        if (socket.destroyed)
          throw new DirectConnectionError("DIRECT_CONNECTION_CLOSED");
        const connection = new DirectConnection(
          CONSTRUCTION_TOKEN,
          socket,
          target,
          peer.publicKey,
          now,
          state,
          clearAbort,
        );
        settled = true;
        clearPending();
        resolve(connection);
      } catch (error) {
        fail(error);
      }
    };

    try {
      timer = setTimeout(
        () => fail(new DirectConnectionError("DIRECT_CONNECTION_TIMEOUT")),
        timeoutMs,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      const { address: host, port } = target.endpoint;
      socket = dial({
        host,
        port,
        servername: DIRECT_TLS_SERVER_NAME,
        ca: target.certificate,
        rejectUnauthorized: true,
        minVersion: "TLSv1.3",
        maxVersion: "TLSv1.3",
        ALPNProtocols: ["http/1.1"],
        highWaterMark: 64 * 1024,
      });
      socket.on("error", onError);
      socket.once("close", onClose);
      socket.once("secureConnect", onSecure);
      // Handles an abort triggered synchronously by the native dial factory.
      if (settled) {
        clearPending();
        destroy(socket);
      } else if (signal?.aborted) onAbort();
    } catch (error) {
      fail(error);
    }
  });
}
