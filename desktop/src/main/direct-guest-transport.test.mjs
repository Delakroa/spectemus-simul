import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { Agent, request } from "node:http";
import { connect as tlsConnect, createServer as tlsServer } from "node:tls";
import { connect as tcpConnect } from "node:net";
import { inspect } from "node:util";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import nativeTest from "node:test";
import { createTestCertificate } from "../test-support/direct-certificates.mjs";
import {
  createDirectHostIdentity,
  parseDirectInvitation,
  DIRECT_TLS_SERVER_NAME,
} from "./direct-invite.mjs";
import { connectDirectPeer } from "./direct-tls.mjs";
import { createDirectGuestServer } from "./direct-guest-server.mjs";
import { connectDirectGuest } from "./direct-guest-client.mjs";
import {
  DIRECT_REDEEM_PATH,
  DIRECT_SESSION_PATH,
  validRedeem,
  validSession,
  validProblem,
  destroyDirectSocket,
} from "./direct-guest-protocol.mjs";

const test = (name, body) => nativeTest(name, { timeout: 10_000 }, body);
const certificate = await createTestCertificate();
const otherCertificate = await createTestCertificate();
const NOW = Math.floor(Date.now() / 1000) * 1000;
const opaque = (size = 16) => randomBytes(size).toString("base64url");
const root = createRequire(new URL("../../../package.json", import.meta.url));
const Ajv = root("ajv/dist/2020.js").default;
const ajv = new Ajv({ strict: true });
root("ajv-formats")(ajv);
const schema = JSON.parse(
  await readFile(
    new URL(
      "../../../contracts/schemas/direct-guest-transport.schema.json",
      import.meta.url,
    ),
  ),
);
ajv.addSchema(schema);
const validates = Object.fromEntries(
  ["redeem", "grant", "session", "problem"].map((name) => [
    name,
    ajv.compile({ $ref: `${schema.$id}#/$defs/${name}` }),
  ]),
);

async function fixture(t, limits = {}) {
  let time = NOW,
    lastSocket;
  const identity = createDirectHostIdentity();
  const room = {
    roomId: opaque(),
    hostFingerprint: identity.summary().hostFingerprint,
    expiresAt: NOW / 1000 + 3600,
    now: () => time,
  };
  const transport = createDirectGuestServer(
    { tls: { pfx: certificate.pfx, passphrase: certificate.passphrase }, room },
    limits,
  );
  const server = transport.getServerForNativeTransport();
  t.after(() => transport.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const issue = () => {
    const issued = identity.createInvitation(
      {
        roomId: room.roomId,
        endpoint: { address: "1.1.1.1", port: 9443 },
        tlsCertificate: certificate.certificate,
      },
      { now: () => time },
    );
    transport.registerInvitation(issued);
    return {
      issued,
      invitation: parseDirectInvitation(issued.getLinkForSharing(), {
        now: () => time,
      }),
    };
  };
  const dependencies = {
    connectTls: (options) => {
      lastSocket = tlsConnect({
        ...options,
        host: "127.0.0.1",
        port: server.address().port,
      });
      return lastSocket;
    },
  };
  const options = { now: () => time };
  return {
    transport,
    server,
    room,
    issue,
    dependencies,
    options,
    socket: () => lastSocket,
    setTime: (value) => {
      time = value;
    },
  };
}
async function native(t, f, invite = f.issue()) {
  const guest = await connectDirectGuest(
    invite.invitation,
    f.options,
    f.dependencies,
  );
  t.after(() => guest.close());
  return guest;
}
async function raw(t, f, invite = f.issue()) {
  const connection = await connectDirectPeer(
    invite.invitation,
    f.options,
    f.dependencies,
  );
  const socket = connection.getSocketForNativeTransport();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  agent.createConnection = () => socket;
  t.after(() => {
    agent.destroy();
    connection.close();
  });
  const send = (method, path, value, headers = {}) =>
    new Promise((resolve, reject) => {
      const data = value === undefined ? undefined : JSON.stringify(value);
      const req = request(
        {
          agent,
          hostname: DIRECT_TLS_SERVER_NAME,
          method,
          path,
          headers: {
            host: DIRECT_TLS_SERVER_NAME,
            ...(data
              ? {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(data),
                }
              : {}),
            ...headers,
          },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("error", reject);
          response.on("end", () => {
            try {
              resolve({
                status: response.statusCode,
                headers: response.headers,
                value: JSON.parse(Buffer.concat(chunks).toString()),
              });
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  return {
    socket,
    send,
    credential: connection.getCredentialForNativeTransport(),
    invite,
  };
}
const redeem = (peer) =>
  peer.send("POST", DIRECT_REDEEM_PATH, {
    schemaVersion: 1,
    credential: peer.credential,
  });
const session = (peer, bearer) =>
  peer.send("GET", DIRECT_SESSION_PATH, undefined, {
    authorization: `Bearer ${bearer}`,
  });

test("real pinned TLS redeems and checks GUEST session without exposing bearer", async (t) => {
  const f = await fixture(t);
  const guest = await native(t, f);
  const summary = await guest.checkAccess();
  assert.equal(summary.role, "GUEST");
  assert.equal(summary.roomId, f.room.roomId);
  assert.equal(summary.closed, false);
  assert.deepEqual(Object.keys(guest), []);
  assert.deepEqual(structuredClone(guest), {});
  assert.equal(inspect(guest, { showHidden: true }).includes("bearer"), false);
  assert.equal(f.transport.summary().activeGuests, 1);
});

test("member revoke immediately disconnects target, not another guest", async (t) => {
  const f = await fixture(t);
  const first = await native(t, f);
  const socket = f.socket();
  const second = await native(t, f);
  const closed = once(socket, "close");
  assert.deepEqual(f.transport.revokeMember(first.summary().memberId), [
    first.summary().memberId,
  ]);
  await closed;
  assert.equal(first.summary().closed, true);
  await assert.rejects(first.checkAccess());
  assert.equal((await second.checkAccess()).closed, false);
  assert.deepEqual(f.transport.revokeMember(first.summary().memberId), [
    first.summary().memberId,
  ]);
});

test("all sockets of a member close; revoked bearer cannot authenticate a fresh socket", async (t) => {
  const f = await fixture(t);
  const first = await raw(t, f);
  const grant = (await redeem(first)).value;
  const second = await raw(t, f);
  assert.equal((await session(second, grant.bearer)).status, 200);
  const closed = [once(first.socket, "close"), once(second.socket, "close")];
  f.transport.revokeMember(grant.member.memberId);
  await Promise.all(closed);
  const third = await raw(t, f);
  const denied = await session(third, grant.bearer);
  assert.equal(denied.status, 401);
  assert.equal(denied.value.code, "DIRECT_SESSION_UNAVAILABLE");
  assert.ok(validates.problem(denied.value));
});

test("invitation revoke closes its guest and replay is denied", async (t) => {
  const f = await fixture(t);
  const invite = f.issue();
  const guest = await native(t, f, invite);
  const socket = f.socket();
  const closed = once(socket, "close");
  f.transport.revokeInvitation(invite.issued.summary().inviteId);
  await closed;
  assert.equal(guest.summary().closed, true);
  await assert.rejects(
    connectDirectGuest(invite.invitation, f.options, f.dependencies),
    { code: "DIRECT_INVITE_UNAVAILABLE" },
  );
});

test("close room terminates all clients and listener; close is repeatable", async (t) => {
  const f = await fixture(t);
  const first = await native(t, f);
  const socket = f.socket();
  const second = await native(t, f);
  const secondSocket = f.socket();
  const closed = [once(socket, "close"), once(secondSocket, "close")];
  await f.transport.close();
  await Promise.all(closed);
  await f.transport.close();
  assert.equal(f.server.listening, false);
  assert.equal(first.summary().closed, true);
  assert.equal(second.summary().closed, true);
  assert.equal(f.transport.summary().activeGuests, 0);
});

test("room expiry disconnects idle authenticated guest without a new request", async (t) => {
  const f = await fixture(t, { expiryPollMs: 20 });
  const guest = await native(t, f);
  const closed = once(f.socket(), "close");
  f.setTime(f.room.expiresAt * 1000);
  await closed;
  assert.equal(guest.summary().closed, true);
  assert.equal(f.transport.summary().closed, true);
});

test("member identity cannot change within a socket", async (t) => {
  const f = await fixture(t);
  const first = await raw(t, f);
  const one = (await redeem(first)).value;
  const second = await raw(t, f);
  const two = (await redeem(second)).value;
  assert.equal((await session(first, two.bearer)).status, 401);
  assert.equal((await session(second, two.bearer)).status, 200);
  assert.notEqual(one.member.memberId, two.member.memberId);
});

test("unknown paths, query credentials, malformed URL, role injection and browser headers are rejected", async (t) => {
  const f = await fixture(t);
  for (const [path, changes, headers] of [
    ["/api/v1/direct/close", {}, {}],
    [DIRECT_REDEEM_PATH + "?secret=x", {}, {}],
    ["/\\", {}, {}],
    [DIRECT_REDEEM_PATH, { role: "HOST" }, {}],
    [DIRECT_REDEEM_PATH, {}, { origin: "https://evil.invalid" }],
    [DIRECT_REDEEM_PATH, {}, { cookie: "wt_session=anything" }],
    [DIRECT_REDEEM_PATH, {}, { "content-encoding": "gzip" }],
    [DIRECT_REDEEM_PATH, {}, { host: "evil.invalid" }],
  ]) {
    const peer = await raw(t, f);
    const result = await peer.send(
      "POST",
      path,
      { schemaVersion: 1, credential: peer.credential, ...changes },
      headers,
    );
    assert.equal(result.status, 400);
    assert.ok(validates.problem(result.value));
  }
  assert.equal(f.transport.summary().activeGuests, 0);
  await native(t, f);
});

test("content length limit rejects before reading body; malformed JSON never redeems", async (t) => {
  const f = await fixture(t);
  const peer = await raw(t, f);
  const response = await peer.send("POST", DIRECT_REDEEM_PATH, undefined, {
    "content-type": "application/json",
    "content-length": "2049",
  });
  assert.equal(response.status, 400);
  const other = await raw(t, f);
  const ended = once(other.socket, "close");
  other.socket.resume();
  other.socket.write(
    `POST ${DIRECT_REDEEM_PATH} HTTP/1.1\r\nHost: ${DIRECT_TLS_SERVER_NAME}\r\nContent-Type: application/json\r\nContent-Length: 1\r\n\r\n{`,
  );
  await ended;
  assert.equal(f.transport.summary().activeGuests, 0);
});

test("global request budget survives new connections and refuses excess requests", async (t) => {
  const f = await fixture(t, { requestLimit: 2 });
  const guest = await native(t, f);
  await guest.checkAccess();
  await assert.rejects(guest.checkAccess(), { code: "DIRECT_RATE_LIMITED" });
  await assert.rejects(
    connectDirectGuest(f.issue().invitation, f.options, f.dependencies),
    { code: "DIRECT_RATE_LIMITED" },
  );
});

test("unauthorized TLS, slow body and unfinished TCP handshake have deadlines", async (t) => {
  const f = await fixture(t, { timeoutMs: 500 });
  const peer = await raw(t, f);
  await once(peer.socket, "close");
  const slow = await raw(t, f);
  const closed = once(slow.socket, "close");
  slow.socket.write(
    `POST ${DIRECT_REDEEM_PATH} HTTP/1.1\r\nHost: ${DIRECT_TLS_SERVER_NAME}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`,
  );
  await closed;
  const tcp = tcpConnect(f.server.address().port, "127.0.0.1");
  tcp.on("error", () => {});
  t.after(() => tcp.destroy());
  await once(tcp, "close");
  assert.equal(f.transport.summary().activeGuests, 0);
});

test("connection cap drops excess TCP peers and releases capacity after close", async (t) => {
  const f = await fixture(t, { connectionLimit: 1 });
  const accepted = once(f.server, "connection");
  const first = tcpConnect(f.server.address().port, "127.0.0.1");
  t.after(() => first.destroy());
  await once(first, "connect");
  const [serverSocket] = await accepted;
  const second = tcpConnect(f.server.address().port, "127.0.0.1");
  t.after(() => second.destroy());
  await once(second, "close");
  const closed = once(first, "close");
  const serverClosed = once(serverSocket, "close");
  first.destroy();
  await Promise.all([closed, serverClosed]);
  const guest = await native(t, f);
  assert.equal((await guest.checkAccess()).closed, false);
});

test("wrong TLS certificate sends no credential and leaves authority untouched", async (t) => {
  const f = await fixture(t);
  const invite = f.issue();
  let bytes = 0;
  const other = tlsServer(
    {
      pfx: otherCertificate.pfx,
      passphrase: otherCertificate.passphrase,
      ALPNProtocols: ["http/1.1"],
      minVersion: "TLSv1.3",
    },
    (socket) =>
      socket.on("data", (data) => {
        bytes += data.length;
      }),
  );
  other.on("tlsClientError", () => {});
  t.after(() => new Promise((resolve) => other.close(resolve)));
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  await assert.rejects(
    connectDirectGuest(invite.invitation, f.options, {
      connectTls: (options) =>
        tlsConnect({
          ...options,
          host: "127.0.0.1",
          port: other.address().port,
        }),
    }),
  );
  assert.equal(bytes, 0);
  assert.equal(f.transport.summary().activeGuests, 0);
});

test("abort after authentication closes transport and prevents further checks", async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  const guest = await connectDirectGuest(
    f.issue().invitation,
    { ...f.options, signal: controller.signal },
    f.dependencies,
  );
  t.after(() => guest.close());
  const closed = once(f.socket(), "close");
  controller.abort();
  await closed;
  await assert.rejects(guest.checkAccess());
});

test("valid and invalid wire fixtures agree with runtime validators", async (t) => {
  const f = await fixture(t);
  const peer = await raw(t, f);
  const request = { schemaVersion: 1, credential: peer.credential };
  const grant = (await redeem(peer)).value;
  const current = (await session(peer, grant.bearer)).value;
  for (const [name, valid, runtime, invalid] of [
    ["redeem", request, validRedeem, { ...request, role: "HOST" }],
    [
      "grant",
      grant,
      (value) => validSession(value, true),
      { ...grant, bearer: "bad" },
    ],
    [
      "session",
      current,
      validSession,
      { ...current, member: { ...current.member, role: "HOST" } },
    ],
  ]) {
    assert.ok(validates[name](valid));
    assert.ok(runtime(valid));
    assert.equal(validates[name](invalid), false);
    assert.equal(runtime(invalid), false);
  }
  const other = await raw(t, f);
  const denied = await session(other, opaque(32));
  assert.ok(validates.problem(denied.value));
  assert.ok(validProblem(denied.value, denied.status));
  assert.equal(validProblem({ ...denied.value, status: 200 }, 200), false);
});

test("cleanup isolates one broken destroy implementation", () => {
  let cleaned = 0;
  const sockets = [
    {
      destroy() {
        throw new Error("private");
      },
    },
    {
      destroy() {
        cleaned++;
      },
    },
  ];
  for (const socket of sockets) destroyDirectSocket(socket);
  assert.equal(cleaned, 1);
});

test("revoke synchronously destroys the accepted TLS socket", async (t) => {
  const f = await fixture(t);
  const accepted = [];
  f.server.on("secureConnection", (socket) => accepted.push(socket));
  const guest = await native(t, f);
  assert.equal(accepted.length, 1);
  f.transport.revokeMember(guest.summary().memberId);
  assert.equal(accepted[0].destroyed, true);
});

test("reconnect after invite expiry uses only the bearer and keeps the original member", async (t) => {
  const f = await fixture(t);
  const { invitation } = f.issue();
  const methods = [];
  f.server.on("request", (req) => methods.push(req.method));
  const guest = await native(t, f, { invitation });
  const initial = guest.summary();
  const previous = f.socket();
  const closed = once(previous, "close");
  previous.destroy();
  await closed;
  f.setTime(invitation.summary().expiresAt * 1000);
  assert.deepEqual(await guest.restoreAccess(), initial);
  assert.notEqual(f.socket(), previous);
  assert.deepEqual(methods, ["POST", "GET"]);
  assert.equal(f.transport.summary().activeGuests, 1);
});

test("revocation denies resume; terminal session cannot dial a second time", async (t) => {
  const f = await fixture(t);
  const guest = await native(t, f);
  const closed = once(f.socket(), "close");
  f.transport.revokeMember(guest.summary().memberId);
  await closed;
  await assert.rejects(guest.restoreAccess(), {
    code: "DIRECT_SESSION_UNAVAILABLE",
  });
  const deniedSocket = f.socket();
  await assert.rejects(guest.restoreAccess(), {
    code: "DIRECT_CONNECTION_CLOSED",
  });
  assert.equal(f.socket(), deniedSocket);
  assert.equal(f.transport.summary().activeGuests, 0);
});

test("expired membership never dials to resume", async (t) => {
  const f = await fixture(t);
  const guest = await native(t, f);
  const original = f.socket();
  f.setTime(f.room.expiresAt * 1000);
  await assert.rejects(guest.restoreAccess(), {
    code: "DIRECT_SESSION_EXPIRED",
  });
  assert.equal(f.socket(), original);
});

test("closing the guest aborts a pending reconnect before TLS completes", async (t) => {
  const f = await fixture(t);
  let stalled,
    pause = false;
  const guest = await connectDirectGuest(f.issue().invitation, f.options, {
    connectTls: (options) => {
      if (!pause) return f.dependencies.connectTls(options);
      stalled = tcpConnect(f.server.address().port, "127.0.0.1");
      return stalled;
    },
  });
  t.after(() => guest.close());
  pause = true;
  const pending = guest.restoreAccess();
  const rejected = assert.rejects(pending, {
    code: "DIRECT_CONNECTION_ABORTED",
  });
  await once(stalled, "connect");
  guest.close();
  await rejected;
  assert.equal(stalled.destroyed, true);
  assert.equal(guest.summary().closed, true);
});

test("resume cannot send bearer to a server with a different TLS key", async (t) => {
  const f = await fixture(t);
  let bytes = 0,
    replaced = false;
  const other = tlsServer(
    {
      pfx: otherCertificate.pfx,
      passphrase: otherCertificate.passphrase,
      ALPNProtocols: ["http/1.1"],
    },
    (socket) => {
      socket.on("error", () => {});
      socket.on("data", (chunk) => (bytes += chunk.length));
    },
  );
  other.on("tlsClientError", () => {});
  other.listen(0, "127.0.0.1");
  await once(other, "listening");
  t.after(() => new Promise((resolve) => other.close(resolve)));
  const guest = await connectDirectGuest(f.issue().invitation, f.options, {
    connectTls: (options) =>
      replaced
        ? tlsConnect({
            ...options,
            host: "127.0.0.1",
            port: other.address().port,
          })
        : f.dependencies.connectTls(options),
  });
  t.after(() => guest.close());
  replaced = true;
  await assert.rejects(guest.restoreAccess(), {
    code: "DIRECT_CONNECTION_UNTRUSTED",
  });
  assert.equal(bytes, 0);
});

test("malformed or redirect responses close client without redial or leaking response detail", async (t) => {
  const identity = createDirectHostIdentity();
  const issued = identity.createInvitation(
    {
      roomId: opaque(),
      endpoint: { address: "1.1.1.1", port: 9443 },
      tlsCertificate: certificate.certificate,
    },
    { now: () => NOW },
  );
  const invitation = parseDirectInvitation(issued.getLinkForSharing(), {
    now: () => NOW,
  });
  for (const response of [
    "HTTP/1.1 302 Found\r\nLocation: https://untrusted.invalid/secret\r\nContent-Length: 2\r\nContent-Type: application/json\r\n\r\n{}",
    "HTTP/1.1 201 Created\r\nContent-Length: 2049\r\nContent-Type: application/json\r\n\r\n",
    "HTTP/1.1 201 Created\r\nContent-Length: 14\r\nContent-Type: application/json\r\n\r\nprivate-secret",
    "HTTP/1.1 201 Created\r\nContent-Length: 2\r\nContent-Type: application/json\r\n\r\n{}",
    "HTTP/1.1 201 Created\r\nContent-Length: 10\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}",
  ]) {
    const sockets = new Set();
    let dials = 0;
    const server = tlsServer(
      {
        pfx: certificate.pfx,
        passphrase: certificate.passphrase,
        minVersion: "TLSv1.3",
        ALPNProtocols: ["http/1.1"],
      },
      (socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.once("close", () => sockets.delete(socket));
        socket.once("data", () => socket.end(response));
      },
    );
    server.on("tlsClientError", () => {});
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      await assert.rejects(
        connectDirectGuest(
          invitation,
          { now: () => NOW },
          {
            connectTls: (options) => {
              dials++;
              return tlsConnect({
                ...options,
                host: "127.0.0.1",
                port: server.address().port,
              });
            },
          },
        ),
        (error) => {
          assert.equal(
            (error.message + error.stack + JSON.stringify(error)).includes(
              "private-secret",
            ),
            false,
          );
          assert.equal(error.cause, undefined);
          return true;
        },
      );
      assert.equal(dials, 1);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  }
});

test("duplicate/excess headers, upgrades and chunked requests cannot redeem", async (t) => {
  const f = await fixture(t);
  for (const extra of [
    `Host: ${DIRECT_TLS_SERVER_NAME}\r\n`,
    Array.from({ length: 33 }, (_, i) => `X-Test-${i}: x\r\n`).join(""),
    "Connection: Upgrade\r\nUpgrade: websocket\r\n",
    "Transfer-Encoding: chunked\r\n",
    "Expect: 100-continue\r\n",
  ]) {
    const peer = await raw(t, f);
    peer.socket.resume();
    const closed = once(peer.socket, "close");
    peer.socket.write(
      `POST ${DIRECT_REDEEM_PATH} HTTP/1.1\r\nHost: ${DIRECT_TLS_SERVER_NAME}\r\n${extra}\r\n`,
    );
    await closed;
  }
  assert.equal(f.transport.summary().activeGuests, 0);
});

test("revocation while redeem body is incomplete prevents session creation", async (t) => {
  const f = await fixture(t);
  const peer = await raw(t, f);
  peer.socket.resume();
  const payload = JSON.stringify({
    schemaVersion: 1,
    credential: peer.credential,
  });
  const closed = once(peer.socket, "close");
  peer.socket.write(
    `POST ${DIRECT_REDEEM_PATH} HTTP/1.1\r\nHost: ${DIRECT_TLS_SERVER_NAME}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload.slice(0, 1)}`,
  );
  f.transport.revokeInvitation(peer.credential.inviteId);
  peer.socket.write(payload.slice(1));
  await closed;
  assert.equal(f.transport.summary().activeGuests, 0);
});
