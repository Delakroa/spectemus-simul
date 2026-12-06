import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { EventEmitter, getEventListeners, once } from "node:events";
import { createServer as createTcpServer } from "node:net";
import { inspect } from "node:util";
import test from "node:test";
import { connect, createServer } from "node:tls";

import { createTestCertificate } from "../test-support/direct-certificates.mjs";
import {
  createDirectHostIdentity,
  parseDirectInvitation,
  isVerifiedDirectInvitation,
  DIRECT_TLS_SERVER_NAME,
} from "./direct-invite.mjs";
import {
  connectDirectPeer,
  DirectConnectionError,
  MAX_DIRECT_CONNECT_TIMEOUT_MS,
} from "./direct-tls.mjs";

const TLS = await createTestCertificate();
const OTHER_TLS = await createTestCertificate();
const NOW = Math.floor(Date.now() / 1000) * 1000;
const clock = () => NOW;

function fixture({ lifetimeSeconds = 600 } = {}) {
  const issued = createDirectHostIdentity().createInvitation(
    {
      roomId: "r".repeat(22),
      endpoint: { address: "1.1.1.1", port: 9443 },
      tlsCertificate: TLS.certificate,
      lifetimeSeconds,
    },
    { now: clock },
  );
  return {
    issued,
    invitation: parseDirectInvitation(issued.getLinkForSharing(), {
      now: clock,
    }),
  };
}

class FakeSocket extends EventEmitter {
  destroyed = false;
  readableEnded = false;
  writableEnded = false;
  authorized = true;
  alpnProtocol = "http/1.1";
  protocol = "TLSv1.3";
  peer = TLS.certificate;
  writes = [];
  destroys = 0;
  getProtocol() {
    return this.protocol;
  }
  getPeerX509Certificate() {
    return this.peer;
  }
  write(bytes) {
    this.writes.push(bytes);
  }
  destroy() {
    this.destroys += 1;
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit("close");
  }
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

async function connected(invitation = fixture().invitation, options = {}) {
  const socket = new FakeSocket();
  let dialOptions;
  const pending = connectDirectPeer(
    invitation,
    { now: clock, ...options },
    {
      connectTls: (value) => {
        dialOptions = value;
        return socket;
      },
    },
  );
  socket.emit("secureConnect");
  return { connection: await pending, socket, dialOptions };
}

test("only parser-issued native invitations can initiate a connection", async () => {
  const { invitation, issued } = fixture();
  assert.equal(isVerifiedDirectInvitation(invitation), true);
  let calls = 0;
  for (const bad of [
    null,
    {},
    invitation.summary(),
    issued,
    Object.create(Object.getPrototypeOf(invitation)),
  ]) {
    assert.equal(isVerifiedDirectInvitation(bad), false);
    await expectCode(
      connectDirectPeer(
        bad,
        { now: clock },
        {
          connectTls: () => {
            calls++;
            return new FakeSocket();
          },
        },
      ),
      "DIRECT_CONNECTION_INVALID_INPUT",
    );
  }
  assert.equal(calls, 0);
});

test("dial options are fixed to the signed endpoint, explicit CA and strict TLS 1.3", async () => {
  const { invitation } = fixture();
  const { connection, socket, dialOptions } = await connected(invitation);
  assert.deepEqual(dialOptions, {
    host: "1.1.1.1",
    port: 9443,
    servername: DIRECT_TLS_SERVER_NAME,
    ca: TLS.certificate.toString(),
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    ALPNProtocols: ["http/1.1"],
    highWaterMark: 65536,
  });
  assert.deepEqual(socket.writes, []);
  assert.equal(connection.getSocketForNativeTransport(), socket);
  assert.equal(connection.summary().closed, false);
  connection.close();
});

test("secret and socket are not implicitly serialized, only explicitly released to native transport", async () => {
  const { invitation, issued } = fixture();
  const { connection } = await connected(invitation);
  assert.deepEqual(
    connection.getCredentialForNativeTransport(),
    issued.getCredentialForHost(),
  );
  const text =
    JSON.stringify(connection) +
    inspect(connection, { showHidden: true }) +
    JSON.stringify(structuredClone(connection));
  assert.equal(
    text.includes(issued.getCredentialForHost().guestCapability),
    false,
  );
  assert.equal(text.includes(issued.getLinkForSharing()), false);
  assert.equal(text.includes("_tlsOptions"), false);
  assert.deepEqual(Reflect.ownKeys(connection), []);
  assert.equal(Object.isFrozen(connection), true);
  assert.equal(Object.isFrozen(connection.summary()), true);
  connection.close();
});

test("expired invitation is rejected before any dial", async () => {
  const { invitation } = fixture({ lifetimeSeconds: 1 });
  let calls = 0;
  await expectCode(
    connectDirectPeer(
      invitation,
      { now: () => NOW + 1000 },
      {
        connectTls: () => {
          calls++;
          return new FakeSocket();
        },
      },
    ),
    "DIRECT_INVITE_EXPIRED",
  );
  assert.equal(calls, 0);
});

test("expiry is rechecked after handshake and on later credential access", async () => {
  const { invitation } = fixture({ lifetimeSeconds: 1 });
  let time = NOW;
  const socket = new FakeSocket();
  const pending = connectDirectPeer(
    invitation,
    { now: () => time },
    { connectTls: () => socket },
  );
  time += 1000;
  socket.emit("secureConnect");
  await expectCode(pending, "DIRECT_INVITE_EXPIRED");
  assert.equal(socket.destroyed, true);
  time = NOW;
  const result = await connected(invitation, { now: () => time });
  time += 1000;
  assert.throws(() => result.connection.getCredentialForNativeTransport(), {
    code: "DIRECT_INVITE_EXPIRED",
  });
  assert.equal(result.connection.summary().closed, true);
  assert.equal(result.socket.destroyed, true);
  result.connection.close();
});

test("unknown overrides and malformed limits fail before networking", async () => {
  const { invitation } = fixture();
  let calls = 0;
  const deps = {
    connectTls: () => {
      calls++;
      return new FakeSocket();
    },
  };
  for (const options of [
    null,
    [],
    { host: "127.0.0.1" },
    { port: 443 },
    { rejectUnauthorized: false },
    { ca: "other" },
    { signal: {} },
    ...[null, 0, -1, 1.5, NaN, Infinity, MAX_DIRECT_CONNECT_TIMEOUT_MS + 1].map(
      (timeoutMs) => ({ timeoutMs }),
    ),
  ])
    await expectCode(
      connectDirectPeer(invitation, options, deps),
      "DIRECT_CONNECTION_INVALID_INPUT",
    );
  for (const now of [null, 1, () => NaN, () => -1])
    await expectCode(
      connectDirectPeer(invitation, { now }, deps),
      "DIRECT_INVITE_INVALID",
    );
  assert.equal(calls, 0);
});

test("pre-aborted signal never dials", async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await expectCode(
    connectDirectPeer(
      fixture().invitation,
      { now: clock, signal: controller.signal },
      {
        connectTls: () => {
          calls++;
          return new FakeSocket();
        },
      },
    ),
    "DIRECT_CONNECTION_ABORTED",
  );
  assert.equal(calls, 0);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("abort during preflight clock validation also prevents networking", async () => {
  const controller = new AbortController();
  let calls = 0;
  await expectCode(
    connectDirectPeer(
      fixture().invitation,
      {
        signal: controller.signal,
        now: () => {
          controller.abort();
          return NOW;
        },
      },
      {
        connectTls: () => {
          calls++;
          return new FakeSocket();
        },
      },
    ),
    "DIRECT_CONNECTION_ABORTED",
  );
  assert.equal(calls, 0);
});

test("abort during handshake destroys the socket and removes its signal listener", async () => {
  const controller = new AbortController();
  const socket = new FakeSocket();
  const pending = connectDirectPeer(
    fixture().invitation,
    { now: clock, signal: controller.signal },
    { connectTls: () => socket },
  );
  controller.abort(new Error("untrusted abort reason"));
  await expectCode(pending, "DIRECT_CONNECTION_ABORTED");
  assert.equal(socket.destroyed, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.doesNotThrow(() => socket.emit("secureConnect"));
  assert.doesNotThrow(() =>
    socket.emit("error", new Error("late raw TLS failure")),
  );
});

test("synchronous abort inside the dial factory also destroys the late socket", async () => {
  const controller = new AbortController();
  const socket = new FakeSocket();
  const pending = connectDirectPeer(
    fixture().invitation,
    { now: clock, signal: controller.signal },
    {
      connectTls: () => {
        controller.abort();
        return socket;
      },
    },
  );
  await expectCode(pending, "DIRECT_CONNECTION_ABORTED");
  assert.equal(socket.destroyed, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(socket.listenerCount("secureConnect"), 0);
});

test("abort after successful handshake closes the connection and revokes local access", async () => {
  const controller = new AbortController();
  const { connection, socket } = await connected(undefined, {
    signal: controller.signal,
  });
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  controller.abort();
  assert.equal(socket.destroyed, true);
  assert.equal(connection.summary().closed, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.throws(() => connection.getCredentialForNativeTransport(), {
    code: "DIRECT_CONNECTION_CLOSED",
  });
  assert.throws(() => connection.getSocketForNativeTransport(), {
    code: "DIRECT_CONNECTION_CLOSED",
  });
});

test("close is idempotent and a closed or half-closed socket cannot release credentials", async () => {
  for (const property of ["destroyed", "readableEnded", "writableEnded"]) {
    const { connection, socket } = await connected();
    socket[property] = true;
    assert.throws(() => connection.getSocketForNativeTransport(), {
      code: "DIRECT_CONNECTION_CLOSED",
    });
    assert.throws(() => connection.getCredentialForNativeTransport(), {
      code: "DIRECT_CONNECTION_CLOSED",
    });
    connection.close();
    connection.close();
    assert.equal(connection.summary().closed, true);
  }
});

test("explicit close immediately removes abort listener even before asynchronous socket close", async () => {
  const controller = new AbortController();
  const { connection, socket } = await connected(undefined, {
    signal: controller.signal,
  });
  socket.destroy = () => {
    socket.destroyed = true;
  };
  connection.close();
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(connection.summary().closed, true);
  assert.throws(() => new connection.constructor(null), {
    code: "DIRECT_CONNECTION_INVALID_INPUT",
  });
});

test("abort raised synchronously during final expiry check cannot return a connection", async () => {
  const controller = new AbortController();
  const socket = new FakeSocket();
  let calls = 0;
  const pending = connectDirectPeer(
    fixture().invitation,
    {
      signal: controller.signal,
      now: () => {
        calls++;
        if (calls === 2) controller.abort();
        return NOW;
      },
    },
    { connectTls: () => socket },
  );
  socket.emit("secureConnect");
  await expectCode(pending, "DIRECT_CONNECTION_ABORTED");
  assert.equal(socket.destroyed, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("malformed or throwing test factories still return safe failures without pending timers", async () => {
  for (const value of [null, {}])
    await expectCode(
      connectDirectPeer(
        fixture().invitation,
        { now: clock },
        { connectTls: () => value },
      ),
      "DIRECT_CONNECTION_FAILED",
    );
  const socket = new FakeSocket();
  socket.destroy = () => {
    throw new Error("raw destroy failure");
  };
  const pending = connectDirectPeer(
    fixture().invitation,
    { now: clock },
    { connectTls: () => socket },
  );
  assert.doesNotThrow(() => socket.emit("error", new Error("raw")));
  await expectCode(pending, "DIRECT_CONNECTION_FAILED");
});

test("timeout destroys a stalled socket and late callbacks cannot revive it", async () => {
  const controller = new AbortController();
  const socket = new FakeSocket();
  const pending = connectDirectPeer(
    fixture().invitation,
    { now: clock, signal: controller.signal, timeoutMs: 20 },
    { connectTls: () => socket },
  );
  await expectCode(pending, "DIRECT_CONNECTION_TIMEOUT");
  assert.equal(socket.destroyed, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  socket.emit("secureConnect");
  assert.deepEqual(socket.writes, []);
});

test("failed authorization, protocol, ALPN and peer key are all fail-closed", async () => {
  for (const change of [
    { authorized: false },
    { protocol: "TLSv1.2" },
    { alpnProtocol: false },
    { alpnProtocol: "h2" },
    { peer: undefined },
    { peer: OTHER_TLS.certificate },
  ]) {
    const socket = Object.assign(new FakeSocket(), change);
    const pending = connectDirectPeer(
      fixture().invitation,
      { now: clock },
      { connectTls: () => socket },
    );
    socket.emit("secureConnect");
    await expectCode(
      pending,
      change.peer === OTHER_TLS.certificate
        ? "DIRECT_PEER_KEY_MISMATCH"
        : "DIRECT_CONNECTION_UNTRUSTED",
    );
    assert.equal(socket.destroyed, true);
    assert.deepEqual(socket.writes, []);
  }
});

test("raw factory, socket and abort errors never leak endpoint, URL, secret or SSL detail", async () => {
  const { invitation, issued } = fixture();
  const raw =
    "1.1.1.1 " +
    issued.getLinkForSharing() +
    " " +
    issued.getCredentialForHost().guestCapability +
    " rawSSLDetail";
  const socket = new FakeSocket();
  const typed = new DirectConnectionError();
  typed.message = raw;
  const malformed = new DirectConnectionError();
  Object.defineProperty(malformed, "code", {
    get() {
      throw new Error(raw);
    },
  });
  const attempts = [
    connectDirectPeer(
      invitation,
      { now: clock },
      {
        connectTls: () => {
          throw new Error(raw);
        },
      },
    ),
    connectDirectPeer(invitation, { now: clock }, { connectTls: () => socket }),
    ...[typed, malformed].map((error) =>
      connectDirectPeer(
        invitation,
        { now: clock },
        {
          connectTls: () => {
            throw error;
          },
        },
      ),
    ),
  ];
  socket.emit("error", new Error(raw));
  for (const pending of attempts)
    await assert.rejects(pending, (error) => {
      assert.ok(error instanceof DirectConnectionError);
      const text = error.message + error.stack + JSON.stringify(error);
      for (const secret of [
        raw,
        issued.getLinkForSharing(),
        issued.getCredentialForHost().guestCapability,
        "1.1.1.1",
        "rawSSLDetail",
      ])
        assert.equal(text.includes(secret), false);
      assert.equal(error.cause, undefined);
      return true;
    });
});

test("peer close/error before or after handshake is terminal and cleans abort subscription", async () => {
  for (const event of ["close", "error"]) {
    const controller = new AbortController();
    const socket = new FakeSocket();
    const pending = connectDirectPeer(
      fixture().invitation,
      { now: clock, signal: controller.signal },
      { connectTls: () => socket },
    );
    socket.emit(event, new Error("raw"));
    await expectCode(pending, "DIRECT_CONNECTION_FAILED");
    assert.equal(socket.destroyed, true);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    const ready = await connected(undefined, { signal: controller.signal });
    ready.socket.emit(event, new Error("raw"));
    assert.equal(ready.connection.summary().closed, true);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    ready.connection.close();
  }
});

async function tlsServer(
  t,
  {
    certificate = TLS,
    minVersion = "TLSv1.3",
    maxVersion = "TLSv1.3",
    ALPNProtocols = ["http/1.1"],
  } = {},
) {
  const sockets = new Set();
  let data = "";
  const server = createServer({
    pfx: certificate.pfx,
    passphrase: certificate.passphrase,
    minVersion,
    maxVersion,
    ALPNProtocols,
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("secureConnection", (socket) => {
    socket.on("error", () => {});
    socket.on("data", (bytes) => {
      data += bytes;
    });
  });
  server.on("tlsClientError", () => {});
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    server,
    data: () => data,
    dial: (options) =>
      connect({ ...options, host: "127.0.0.1", port: server.address().port }),
  };
}

test("real TLS peer is authenticated before application data is sent", async (t) => {
  const server = await tlsServer(t);
  const { invitation, issued } = fixture();
  const connection = await connectDirectPeer(
    invitation,
    { now: clock },
    { connectTls: server.dial },
  );
  t.after(() => connection.close());
  assert.equal(connection.getSocketForNativeTransport().authorized, true);
  assert.deepEqual(
    connection.getCredentialForNativeTransport(),
    issued.getCredentialForHost(),
  );
  assert.equal(server.data(), "");
  const socket = connection.getSocketForNativeTransport();
  socket.end("authenticated test data");
  await once(socket, "close");
  assert.equal(server.data(), "authenticated test data");
  assert.equal(connection.summary().closed, true);
});

test("real TLS with the wrong certificate is rejected without application data", async (t) => {
  const server = await tlsServer(t, { certificate: OTHER_TLS });
  await expectCode(
    connectDirectPeer(
      fixture().invitation,
      { now: clock },
      { connectTls: server.dial },
    ),
    "DIRECT_CONNECTION_FAILED",
  );
  assert.equal(server.data(), "");
});

test("real TLS cannot downgrade to 1.2 and requires negotiated HTTP/1.1", async (t) => {
  const legacy = await tlsServer(t, {
    minVersion: "TLSv1.2",
    maxVersion: "TLSv1.2",
  });
  await expectCode(
    connectDirectPeer(
      fixture().invitation,
      { now: clock },
      { connectTls: legacy.dial },
    ),
    "DIRECT_CONNECTION_FAILED",
  );
  assert.equal(legacy.data(), "");
  const noAlpn = await tlsServer(t, { ALPNProtocols: [] });
  await expectCode(
    connectDirectPeer(
      fixture().invitation,
      { now: clock },
      { connectTls: noAlpn.dial },
    ),
    "DIRECT_CONNECTION_UNTRUSTED",
  );
  assert.equal(noAlpn.data(), "");
});

test("stalled real TCP handshake is aborted and does not outlive its controller", async (t) => {
  const peers = new Set();
  const server = createTcpServer((socket) => {
    peers.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => peers.delete(socket));
  });
  t.after(async () => {
    for (const peer of peers) peer.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const controller = new AbortController();
  let socket;
  const pending = connectDirectPeer(
    fixture().invitation,
    { now: clock, signal: controller.signal },
    {
      connectTls: (options) => {
        socket = connect({
          ...options,
          host: "127.0.0.1",
          port: server.address().port,
        });
        return socket;
      },
    },
  );
  await once(socket, "connect");
  controller.abort();
  await expectCode(pending, "DIRECT_CONNECTION_ABORTED");
  assert.equal(socket.destroyed, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
