import { Agent, request } from "node:http";
import { connectDirectPeer, DirectConnectionError } from "./direct-tls.mjs";
import { DIRECT_TLS_SERVER_NAME } from "./direct-invite.mjs";
import {
  DIRECT_BODY_LIMIT,
  DIRECT_HEADER_LIMIT,
  DIRECT_REDEEM_PATH,
  DIRECT_SESSION_PATH,
  DirectTransportError,
  validSession,
  validProblem,
} from "./direct-guest-protocol.mjs";

function exchange(agent, path, { credential, bearer } = {}) {
  return new Promise((resolve, reject) => {
    let req,
      timer,
      settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        req?.destroy();
        reject(error);
      } else resolve(value);
    };
    try {
      const payload = credential
        ? JSON.stringify({ schemaVersion: 1, credential })
        : undefined;
      req = request({
        agent,
        hostname: DIRECT_TLS_SERVER_NAME,
        method: credential ? "POST" : "GET",
        path,
        maxHeaderSize: DIRECT_HEADER_LIMIT,
        headers: {
          host: DIRECT_TLS_SERVER_NAME,
          ...(credential
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : { authorization: `Bearer ${bearer}` }),
        },
      });
      timer = setTimeout(() => finish(new DirectTransportError()), 5000);
      req.on("error", () => finish(new DirectTransportError()));
      req.on("upgrade", (_response, socket) => {
        socket.destroy();
        finish(new DirectTransportError("DIRECT_PROTOCOL_INVALID"));
      });
      req.on("response", (response) => {
        const chunks = [];
        let size = 0;
        const length = response.headers["content-length"];
        if (
          response.headers["transfer-encoding"] !== undefined ||
          response.headers["content-encoding"] !== undefined ||
          typeof length !== "string" ||
          !/^[1-9][0-9]{0,3}$/.test(length) ||
          Number(length) > DIRECT_BODY_LIMIT
        ) {
          response.destroy();
          finish(new DirectTransportError("DIRECT_PROTOCOL_INVALID"));
          return;
        }
        response.on("error", () => finish(new DirectTransportError()));
        response.on("aborted", () => finish(new DirectTransportError()));
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > DIRECT_BODY_LIMIT || size > Number(length)) {
            response.destroy();
            finish(new DirectTransportError("DIRECT_PROTOCOL_INVALID"));
          } else chunks.push(chunk);
        });
        response.on("end", () => {
          try {
            if (size !== Number(length)) throw new Error();
            const value = JSON.parse(
              new TextDecoder("utf-8", { fatal: true }).decode(
                Buffer.concat(chunks),
              ),
            );
            if (
              response.statusCode === (credential ? 201 : 200) &&
              response.headers["content-type"] === "application/json" &&
              validSession(value, Boolean(credential))
            )
              finish(undefined, value);
            else if (
              response.headers["content-type"] === "application/problem+json" &&
              validProblem(value, response.statusCode)
            )
              finish(new DirectTransportError(value.code));
            else throw new Error();
          } catch {
            finish(new DirectTransportError("DIRECT_PROTOCOL_INVALID"));
          }
        });
      });
      req.end(payload);
    } catch {
      finish(new DirectTransportError());
    }
  });
}

class NativeGuestSession {
  #connection;
  #agent;
  #bearer;
  #member;
  #restore;
  #cancel;
  #ended = false;
  #busy = false;
  constructor(connection, agent, grant, restore, cancel) {
    this.#connection = connection;
    this.#agent = agent;
    this.#bearer = grant.bearer;
    this.#member = Object.freeze(grant.member);
    this.#restore = restore;
    this.#cancel = cancel;
    Object.freeze(this);
  }
  summary() {
    return Object.freeze({
      ...this.#member,
      closed: this.#connection?.summary().closed ?? true,
    });
  }
  toJSON() {
    return this.summary();
  }
  close() {
    this.#ended = true;
    this.#cancel.abort();
    this.#disconnect();
    this.#bearer = undefined;
  }
  #disconnect() {
    this.#connection?.close();
    this.#agent?.destroy();
    this.#connection = undefined;
    this.#agent = undefined;
  }
  watchDisconnect(listener) {
    const socket = this.#connection?.getSocketForNativeTransport();
    if (!socket) throw new DirectConnectionError("DIRECT_CONNECTION_CLOSED");
    socket.once("close", listener);
    return () => socket.off("close", listener);
  }
  async #verify(reconnect) {
    if (this.#busy) throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
    if (this.#ended)
      throw new DirectConnectionError("DIRECT_CONNECTION_CLOSED");
    this.#busy = true;
    try {
      this.#restore.assertActive();
      if (reconnect) {
        this.#disconnect();
        const connection = await this.#restore.dial();
        if (this.#ended) {
          connection.close();
          throw new DirectConnectionError("DIRECT_CONNECTION_ABORTED");
        }
        this.#connection = connection;
        this.#agent = agentFor(connection);
      }
      if (!this.#connection)
        throw new DirectConnectionError("DIRECT_CONNECTION_CLOSED");
      this.#connection.getSocketForNativeTransport();
      const value = await exchange(this.#agent, DIRECT_SESSION_PATH, {
        bearer: this.#bearer,
      });
      if (
        value.member.roomId !== this.#member.roomId ||
        value.member.memberId !== this.#member.memberId ||
        value.member.expiresAt !== this.#member.expiresAt
      )
        throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
      this.#restore.assertActive();
      if (this.#ended)
        throw new DirectConnectionError("DIRECT_CONNECTION_ABORTED");
      this.#connection.getSocketForNativeTransport();
      return this.summary();
    } catch (error) {
      this.#disconnect();
      if (!canRestoreDirectGuest(error)) this.close();
      throw error instanceof DirectTransportError ||
        error instanceof DirectConnectionError
        ? error
        : new DirectTransportError();
    } finally {
      this.#busy = false;
    }
  }
  checkAccess() {
    return this.#verify(false);
  }
  restoreAccess() {
    return this.#verify(true);
  }
}

export function canRestoreDirectGuest(error) {
  return [
    "DIRECT_CONNECTION_CLOSED",
    "DIRECT_CONNECTION_FAILED",
    "DIRECT_CONNECTION_TIMEOUT",
    "DIRECT_TRANSPORT_FAILED",
    "DIRECT_RATE_LIMITED",
  ].includes(error?.code);
}

function agentFor(connection) {
  const agent = new Agent({
    proxyEnv: {},
    keepAlive: true,
    maxSockets: 1,
    maxTotalSockets: 1,
    maxFreeSockets: 1,
  });
  let assigned = false;
  agent.createConnection = (_options, callback) => {
    try {
      if (assigned) throw new Error();
      assigned = true;
      return connection.getSocketForNativeTransport();
    } catch {
      callback(new DirectTransportError());
    }
  };
  return agent;
}

// Each HTTP agent receives exactly one authenticated TLS socket, no redial or proxy.
export async function connectDirectGuest(
  invitation,
  options = {},
  dependencies = {},
) {
  const cancel = new AbortController();
  options = {
    ...options,
    signal:
      options.signal === undefined
        ? cancel.signal
        : AbortSignal.any([cancel.signal, options.signal]),
  };
  const connection = await connectDirectPeer(invitation, options, dependencies);
  const agent = agentFor(connection);
  try {
    const grant = await exchange(agent, DIRECT_REDEEM_PATH, {
      credential: connection.getCredentialForNativeTransport(),
    });
    if (grant.member.roomId !== invitation.summary().roomId)
      throw new DirectTransportError("DIRECT_PROTOCOL_INVALID");
    connection.getSocketForNativeTransport();
    const restore = connection.createSessionDialForNativeTransport(
      grant.member.expiresAt,
      options,
      dependencies,
    );
    return new NativeGuestSession(connection, agent, grant, restore, cancel);
  } catch (error) {
    connection.close();
    agent.destroy();
    throw error instanceof DirectTransportError
      ? error
      : new DirectTransportError();
  }
}
