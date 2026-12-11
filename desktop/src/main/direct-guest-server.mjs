import { createServer } from "node:https";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  createDirectGuestAuthority,
  DirectAccessError,
} from "./direct-guest-authority.mjs";
import { DIRECT_TLS_SERVER_NAME } from "./direct-invite.mjs";
import {
  DIRECT_BODY_LIMIT,
  DIRECT_HEADER_LIMIT,
  DIRECT_REDEEM_PATH,
  DIRECT_SESSION_PATH,
  DIRECT_STATUS,
  DirectTransportError,
  validRedeem,
  destroyDirectSocket,
  exact,
} from "./direct-guest-protocol.mjs";

function bucket(limit) {
  let tokens = limit,
    previous = performance.now();
  return () => {
    const now = performance.now();
    tokens = Math.min(limit, tokens + ((now - previous) * limit) / 60_000);
    previous = now;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}
function body(request, length) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      request.off("data", data);
      request.off("end", end);
      request.off("error", fail);
      request.off("close", fail);
    };
    const fail = () => {
      cleanup();
      reject(new DirectTransportError("DIRECT_PROTOCOL_INVALID"));
    };
    const data = (chunk) => {
      size += chunk.length;
      if (size > length || size > DIRECT_BODY_LIMIT) {
        request.pause();
        fail();
      } else chunks.push(chunk);
    };
    const end = () => {
      cleanup();
      try {
        if (size !== length) throw new Error();
        resolve(
          JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(
              Buffer.concat(chunks),
            ),
          ),
        );
      } catch {
        reject(new DirectTransportError("DIRECT_PROTOCOL_INVALID"));
      }
    };
    request.on("data", data);
    request.once("end", end);
    request.once("error", fail);
    request.once("close", fail);
  });
}

// Main-only factory: no listen, IPC or global runtime side effects.
export function createDirectGuestServer({ tls, room }, limits = {}) {
  if (!exact(tls, ["pfx", "passphrase"]) && !exact(tls, ["key", "cert"]))
    throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
  const defaults = {
    timeoutMs: 5000,
    expiryPollMs: 1000,
    connectionLimit: 32,
    requestLimit: 120,
  };
  if (!exact({ ...defaults, ...limits }, Object.keys(defaults)))
    throw new DirectTransportError();
  const config = { ...defaults, ...limits };
  for (const key of Object.keys(defaults))
    if (
      !Number.isInteger(config[key]) ||
      config[key] < 1 ||
      config[key] > defaults[key]
    )
      throw new DirectTransportError();
  const authority = createDirectGuestAuthority(room);
  const rawSockets = new Set();
  const peers = new Map();
  const acceptConnection = bucket(60);
  const acceptRequest = bucket(config.requestLimit);
  let closed = false,
    expiryTimer;
  const server = createServer({
    ...tls,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ALPNProtocols: ["http/1.1"],
    handshakeTimeout: config.timeoutMs,
    maxHeaderSize: DIRECT_HEADER_LIMIT,
    headersTimeout: config.timeoutMs,
    requestTimeout: config.timeoutMs,
    connectionsCheckingInterval: Math.min(config.timeoutMs, 1000),
    keepAliveTimeout: 60_000,
    highWaterMark: 16 * 1024,
  });
  server.maxConnections = config.connectionLimit;
  // Keep one sentinel beyond the allowed count so truncation cannot hide overflow.
  server.maxHeadersCount = 33;
  const disconnect = (ids) => {
    for (const [socket, peer] of peers)
      if (ids.includes(peer.memberId)) destroyDirectSocket(socket);
    return ids;
  };
  const shutDown = () => {
    closed = true;
    clearInterval(expiryTimer);
    authority.close();
    for (const socket of peers.keys()) destroyDirectSocket(socket);
    for (const socket of rawSockets) destroyDirectSocket(socket);
  };
  const close = () => {
    shutDown();
    return new Promise((resolve) => server.close(() => resolve()));
  };
  server.on("close", shutDown);
  server.on("connection", (socket) => {
    socket.on("error", () => {});
    if (
      closed ||
      rawSockets.size >= config.connectionLimit ||
      !acceptConnection()
    ) {
      destroyDirectSocket(socket);
      return;
    }
    rawSockets.add(socket);
    socket.once("close", () => rawSockets.delete(socket));
  });
  server.on("secureConnection", (socket) => {
    socket.on("error", () => {});
    if (
      closed ||
      socket.getProtocol() !== "TLSv1.3" ||
      socket.alpnProtocol !== "http/1.1"
    ) {
      destroyDirectSocket(socket);
      return;
    }
    const peer = {
      memberId: undefined,
      timer: setTimeout(() => destroyDirectSocket(socket), config.timeoutMs),
      accept: bucket(30),
    };
    peers.set(socket, peer);
    socket.once("close", () => {
      clearTimeout(peer.timer);
      peers.delete(socket);
    });
  });
  server.on("tlsClientError", () => {});
  server.on("clientError", (_error, socket) => destroyDirectSocket(socket));
  server.on("upgrade", (_request, socket) => destroyDirectSocket(socket));
  server.on("connect", (_request, socket) => destroyDirectSocket(socket));
  server.on("checkContinue", (request) => destroyDirectSocket(request.socket));
  server.on("checkExpectation", (request) =>
    destroyDirectSocket(request.socket),
  );
  server.on("error", shutDown);
  const respond = (response, status, value, problem = false) => {
    response.writeHead(status, {
      "content-type": problem ? "application/problem+json" : "application/json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(problem ? { connection: "close" } : {}),
      "content-length": Buffer.byteLength(JSON.stringify(value)),
    });
    response.end(JSON.stringify(value));
  };
  const handle = async (request, response) => {
    const peer = peers.get(request.socket);
    if (closed || !peer)
      throw new DirectTransportError("DIRECT_ROOM_UNAVAILABLE");
    if (!acceptRequest() || !peer.accept())
      throw new DirectTransportError("DIRECT_RATE_LIMITED");
    const headers = request.headers;
    const names = request.rawHeaders
      .filter((_, i) => i % 2 === 0)
      .map((name) => name.toLowerCase());
    if (
      new Set(names).size !== names.length ||
      names.length > 32 ||
      headers.host !== DIRECT_TLS_SERVER_NAME ||
      headers.origin !== undefined ||
      headers.cookie !== undefined ||
      headers["transfer-encoding"] !== undefined ||
      headers["content-encoding"] !== undefined ||
      headers.expect !== undefined ||
      request.httpVersion !== "1.1"
    )
      throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
    if (request.method === "POST" && request.url === DIRECT_REDEEM_PATH) {
      if (
        peer.memberId ||
        headers.authorization !== undefined ||
        headers["content-type"] !== "application/json" ||
        !/^[1-9][0-9]{0,3}$/.test(headers["content-length"] ?? "") ||
        Number(headers["content-length"]) > DIRECT_BODY_LIMIT
      )
        throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
      const value = await body(request, Number(headers["content-length"]));
      if (
        request.socket.destroyed ||
        closed ||
        peer.memberId ||
        !validRedeem(value)
      )
        throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
      const grant = authority.redeem(value.credential);
      peer.memberId = grant.summary().memberId;
      clearTimeout(peer.timer);
      respond(response, 201, {
        schemaVersion: 1,
        member: grant.summary(),
        bearer: grant.getBearerForNativeTransport(),
      });
    } else if (
      request.method === "GET" &&
      request.url === DIRECT_SESSION_PATH
    ) {
      if (
        headers["content-length"] !== undefined &&
        headers["content-length"] !== "0"
      )
        throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
      if (
        typeof headers.authorization !== "string" ||
        !/^Bearer [A-Za-z0-9_-]{43}$/.test(headers.authorization)
      )
        throw new DirectTransportError("DIRECT_SESSION_UNAVAILABLE");
      const member = authority.authorize(headers.authorization.slice(7));
      if (peer.memberId && peer.memberId !== member.memberId)
        throw new DirectTransportError("DIRECT_SESSION_UNAVAILABLE");
      peer.memberId = member.memberId;
      clearTimeout(peer.timer);
      respond(response, 200, { schemaVersion: 1, member });
    } else throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
  };
  server.on("request", (request, response) => {
    request.on("error", () => {});
    response.on("error", () => destroyDirectSocket(request.socket));
    const timer = setTimeout(
      () => destroyDirectSocket(request.socket),
      config.timeoutMs,
    );
    const clear = () => clearTimeout(timer);
    response.once("close", clear);
    response.once("finish", clear);
    void handle(request, response).catch((error) => {
      if (response.destroyed || request.socket.destroyed) return;
      try {
        const code =
          error instanceof DirectAccessError ||
          error instanceof DirectTransportError
            ? error.code
            : "DIRECT_TRANSPORT_FAILED";
        const safe = Object.hasOwn(DIRECT_STATUS, code)
          ? code
          : "DIRECT_TRANSPORT_FAILED";
        respond(
          response,
          DIRECT_STATUS[safe],
          {
            type: "about:blank",
            title: "Запрос прямого доступа отклонён.",
            status: DIRECT_STATUS[safe],
            code: safe,
            correlationId: randomUUID(),
            retryable: false,
          },
          true,
        );
      } catch {
        destroyDirectSocket(request.socket);
      }
    });
  });
  expiryTimer = setInterval(() => {
    try {
      if (authority.summary().closed) void close();
    } catch {
      void close();
    }
  }, config.expiryPollMs);
  expiryTimer.unref();
  const summary = () =>
    Object.freeze({
      ...authority.summary(),
      closed: closed || authority.summary().closed,
      connections: peers.size,
    });
  return Object.freeze({
    getServerForNativeTransport: () => server,
    registerInvitation: (issued) => authority.registerInvitation(issued),
    revokeMember: (id) => disconnect(authority.revokeMember(id)),
    revokeInvitation: (id) => disconnect(authority.revokeInvitation(id)),
    close,
    summary,
    toJSON: summary,
  });
}
