import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect } from "node:tls";
import { createDirectGuestServer } from "./direct-guest-server.mjs";
import { connectDirectGuest } from "./direct-guest-client.mjs";
import {
  createDirectHostIdentity,
  parseDirectInvitation,
} from "./direct-invite.mjs";
import {
  createDirectHostCertificate,
  resolveDirectKeytool,
} from "./direct-host-certificate.mjs";
import {
  createDirectHostRoom,
  directBindCandidates,
} from "./direct-host-room.mjs";

const settings = {
  bind: "192.168.10.8",
  port: 9443,
  publicAddress: "1.1.1.1",
  publicPort: 9444,
};
const addresses = () => ({
  en: [
    { address: settings.bind, internal: false },
    { address: "2606:4700:0:0::1111", internal: false },
    { address: "::1", internal: true },
    { address: "100.64.5.7", internal: false },
    { address: "169.254.1.2", internal: false },
    { address: "fd00::1", internal: false },
    { address: "fe80::1%en0", internal: false },
    { address: "2001:db8::1", internal: false },
  ],
});
const keytool = resolveDirectKeytool({ packaged: false });
async function fixture(t, overrides = {}) {
  const states = [],
    copied = [],
    binds = [];
  let server,
    loaded = 0,
    generated = 0,
    time = Date.now();
  const temp = await mkdtemp(join(tmpdir(), "spectemus-direct-host-test-"));
  const identity = createDirectHostIdentity();
  const room = createDirectHostRoom({
    loadIdentity: async () => {
      loaded++;
      return identity;
    },
    makeCertificate: (signal) => {
      generated++;
      return createDirectHostCertificate(keytool, signal, temp);
    },
    writeClipboard: (value) => copied.push(value),
    publish: (state) => states.push(state),
    interfaces: addresses,
    now: () => time,
    createTransport: (options) => {
      const transport = createDirectGuestServer(options, { expiryPollMs: 20 });
      server = transport.getServerForNativeTransport();
      return transport;
    },
    bindServer: async (target, config, signal) => {
      binds.push(config);
      target.listen({ host: "127.0.0.1", port: 0, signal });
      await once(target, "listening", { signal });
    },
    ...overrides,
  });
  t.after(async () => {
    await room.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  const copy = (index = 0) => {
    room.copy("link", room.snapshot().invitations[index].inviteId);
    return parseDirectInvitation(copied.at(-1), {
      now: () => time,
      expectedHostFingerprint: identity.summary().hostFingerprint,
    });
  };
  const dial = async (invite) => {
    let socket;
    const guest = await connectDirectGuest(
      invite,
      { now: () => time },
      {
        connectTls: (options) => {
          assert.deepEqual(
            [options.host, options.port],
            [invite.getEndpoint().address, invite.getEndpoint().port],
          );
          socket = connect({
            ...options,
            host: "127.0.0.1",
            port: server.address().port,
          });
          return socket;
        },
      },
    );
    t.after(() => guest.close());
    return { guest, socket };
  };
  return {
    room,
    states,
    copied,
    binds,
    copy,
    dial,
    temp,
    identity,
    server: () => server,
    usage: () => [loaded, generated],
    setTime: (value) => {
      time = value;
    },
  };
}

test("local address selection excludes wildcard, loopback, CGNAT and non-routable IPv6", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(directBindCandidates(addresses()), [
    "192.168.10.8",
    "2606:4700::1111",
  ]);
  for (const changes of [
    { bind: "0.0.0.0" },
    { bind: "::" },
    { bind: "1.1.1.1" },
    { bind: "127.0.0.1" },
    { bind: "192.168.10.9" },
    { publicAddress: "100.64.5.7" },
    { publicAddress: "192.168.10.8" },
    { publicAddress: "2606:4700::1111" },
    { publicAddress: "spectemus.example" },
    { bind: "2606:4700::1111", publicAddress: "2606:4700::1111" },
    { port: 0 },
    { publicPort: 65536 },
    { shell: true },
  ]) {
    await f.room.start({ ...settings, ...changes });
    assert.equal(f.room.snapshot().code, "DIRECT_HOST_NETWORK_INVALID");
  }
  assert.deepEqual(f.usage(), [0, 0]);
  assert.deepEqual(f.binds, []);
});

test("keytool resolves only bundled executable in installers and development JAVA_HOME otherwise", () => {
  const root = join(tmpdir(), "resource root");
  for (const platform of ["darwin", "win32"]) {
    const name = platform === "win32" ? "keytool.exe" : "keytool";
    assert.equal(
      resolveDirectKeytool({
        packaged: true,
        resourcesPath: root,
        javaHome: "ignored",
        platform,
      }),
      join(root, "sidecars", "runtime", "bin", name),
    );
    assert.equal(
      resolveDirectKeytool({ packaged: false, javaHome: root, platform }),
      join(root, "bin", name),
    );
  }
});

test("explicit host start issues signed invite; guest enters through locally generated TLS", async (t) => {
  const f = await fixture(t);
  assert.equal(f.server(), undefined);
  await Promise.all([f.room.start(settings), f.room.start(settings)]);
  assert.deepEqual(f.usage(), [1, 1]);
  assert.deepEqual(f.binds, [
    {
      bind: settings.bind,
      port: settings.port,
      endpoint: { address: settings.publicAddress, port: settings.publicPort },
    },
  ]);
  assert.equal(f.room.snapshot().phase, "active");
  assert.deepEqual(await readdir(f.temp), []);
  const invite = f.copy();
  const { guest } = await f.dial(invite);
  assert.equal((await guest.checkAccess()).role, "GUEST");
  assert.equal(
    invite.summary().hostFingerprint,
    f.room.snapshot().hostFingerprint,
  );
  assert.equal(invite.summary().expiresAt < f.room.snapshot().expiresAt, true);
  f.room.copy("fingerprint", undefined);
  assert.equal(f.copied.at(-1), invite.summary().hostFingerprint);
  for (const secret of [
    f.copied[0],
    "pfx",
    "passphrase",
    "bearer",
    "guestCapability",
  ])
    assert.equal(JSON.stringify(f.states).includes(secret), false);
  await f.room.stop();
  assert.equal(f.server().listening, false);
  assert.equal(f.room.snapshot().phase, "idle");
});

test("revoke one link disconnects its guest and does not invalidate another link", async (t) => {
  const f = await fixture(t);
  await f.room.start(settings);
  const invite = f.copy();
  const { socket } = await f.dial(invite);
  f.room.issue();
  const second = f.copy(1);
  const ended = once(socket, "close");
  f.room.revoke(invite.summary().inviteId);
  await ended;
  f.room.copy("link", invite.summary().inviteId);
  assert.equal(f.room.snapshot().code, "DIRECT_HOST_INVITE_UNAVAILABLE");
  await assert.rejects(f.dial(invite), { code: "DIRECT_INVITE_UNAVAILABLE" });
  assert.equal(
    (await (await f.dial(second)).guest.checkAccess()).role,
    "GUEST",
  );
});

test("room expiry and later restart preserve fingerprint but rotate TLS certificate", async (t) => {
  const f = await fixture(t);
  await f.room.start(settings);
  const first = f.copy();
  const expiresAt = f.room.snapshot().expiresAt;
  const ended = once(f.server(), "close");
  f.setTime(expiresAt * 1000);
  await ended;
  assert.equal(f.room.snapshot().code, "DIRECT_HOST_ROOM_CLOSED");
  f.setTime(Date.now());
  await f.room.start(settings);
  const second = f.copy();
  assert.notEqual(
    first.getTrustedCertificate(),
    second.getTrustedCertificate(),
  );
  assert.equal(
    first.summary().hostFingerprint,
    second.summary().hostFingerprint,
  );
  assert.notEqual(first.summary().roomId, second.summary().roomId);
});

test("moving wall clock backwards cannot keep room open past its lifetime", async (t) => {
  let ticks = 0;
  const f = await fixture(t, { monotonic: () => ticks });
  await f.room.start(settings);
  const ended = once(f.server(), "close");
  f.setTime(Date.now() - 3_600_000);
  ticks = 3_600_000;
  await ended;
  assert.equal(f.room.snapshot().code, "DIRECT_HOST_ROOM_CLOSED");
});

test("denied OS key storage never creates a TLS certificate or starts listener", async (t) => {
  const f = await fixture(t, {
    loadIdentity: async () => {
      throw new Error("private secret");
    },
  });
  await f.room.start(settings);
  assert.deepEqual(f.room.snapshot(), {
    phase: "idle",
    code: "DIRECT_HOST_STORAGE_FAILED",
  });
  assert.equal(f.server(), undefined);
  assert.deepEqual(f.usage(), [0, 0]);
});

test("cancel while loading identity never opens a listener after late settlement", async (t) => {
  let finish;
  const f = await fixture(t, {
    loadIdentity: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const pending = f.room.start(settings);
  await Promise.resolve();
  const stopped = f.room.stop();
  assert.equal(f.room.snapshot().phase, "closing");
  finish(f.identity);
  await Promise.all([pending, stopped]);
  assert.equal(f.room.snapshot().phase, "idle");
  assert.equal(f.server(), undefined);
  assert.deepEqual(f.usage(), [0, 0]);
});

test("address removed during setup stops before binding and cleans certificate files", async (t) => {
  let read = 0;
  const f = await fixture(t, {
    interfaces: () => (read++ === 0 ? addresses() : {}),
  });
  await f.room.start(settings);
  assert.equal(f.room.snapshot().code, "DIRECT_HOST_NETWORK_INVALID");
  assert.equal(f.server().listening, false);
  assert.deepEqual(await readdir(f.temp), []);
});

test("occupied port fails closed without issuing any link", async (t) => {
  const taken = createServer().listen(0, "127.0.0.1");
  await once(taken, "listening");
  t.after(() => new Promise((resolve) => taken.close(resolve)));
  const f = await fixture(t, {
    bindServer: async (server) => {
      server.listen(taken.address().port, "127.0.0.1");
      await once(server, "listening");
    },
  });
  await f.room.start(settings);
  assert.deepEqual(f.room.snapshot(), {
    phase: "idle",
    code: "DIRECT_HOST_PORT_IN_USE",
  });
  assert.deepEqual(f.copied, []);
});

test("native listen passes only the selected IPv6 address and port, with IPv6 only", async (t) => {
  let listened;
  const f = await fixture(t, {
    bindServer: undefined,
    createTransport: (options) => {
      const transport = createDirectGuestServer(options);
      const server = transport.getServerForNativeTransport();
      const original = server.listen.bind(server);
      server.listen = (args) => {
        listened = args;
        // Verify the real production selection but open only a loopback test socket.
        return original({ host: "127.0.0.1", port: 0, signal: args.signal });
      };
      return transport;
    },
  });
  await f.room.start({
    ...settings,
    bind: "2606:4700::1111",
    publicAddress: "2606:4700::1111",
    publicPort: settings.port,
  });
  assert.deepEqual(
    { ...listened, signal: undefined },
    { host: "2606:4700::1111", port: 9443, ipv6Only: true, signal: undefined },
  );
  assert.equal(f.room.snapshot().phase, "active");
  await f.room.stop();
});

test("failed certificate subprocess leaves no files and exposes no subprocess details", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    createDirectHostCertificate(
      join(f.temp, "missing-keytool"),
      undefined,
      f.temp,
    ),
    { message: "DIRECT_HOST_CERTIFICATE_FAILED" },
  );
  assert.deepEqual(await readdir(f.temp), []);
});
