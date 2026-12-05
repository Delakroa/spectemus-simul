import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertPublicHttpsOrigin,
  createDeviceBindingController as createRealDeviceBindingController,
} from "./device-binding.mjs";
import { runAsIpcResult } from "./ipc-result.mjs";

const fixtureNow = Date.parse("2026-11-10T10:00:00Z");
function createDeviceBindingController(options) {
  return createRealDeviceBindingController({
    now: () => fixtureNow,
    ...options,
  });
}

test("rejects loopback and IP public API origins", () => {
  assert.throws(() => assertPublicHttpsOrigin("http://127.0.0.1:8080"));
  assert.throws(() => assertPublicHttpsOrigin("https://192.168.1.10"));
  assert.throws(() =>
    assertPublicHttpsOrigin("https://user:pass@app.example.test"),
  );
  assert.equal(
    assertPublicHttpsOrigin("https://app.example.test/"),
    "https://app.example.test",
  );
});

test("keeps device credential out of renderer payload, validates openExternal and cancels poll", async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), "spectemus-binding-"));
  const opened = [];
  const memory = new Map();
  const safeStorageImpl = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`enc:${value}`, "utf8"),
    decryptString: (buffer) => Buffer.from(buffer).toString("utf8").slice(4),
  };
  const fetchImpl = async (url, init = {}) => {
    if (
      String(url).endsWith("/api/v2/auth/device-bindings") &&
      init.method === "POST"
    ) {
      return jsonResponse(201, {
        bindingId: "11111111-1111-4111-8111-111111111111",
        userCode: "ABCD-EFGH",
        verificationUri:
          "https://app.example.test/internet/link#binding=11111111-1111-4111-8111-111111111111",
        expiresAt: new Date(fixtureNow + 60_000).toISOString(),
        intervalSeconds: 1,
        deviceCode: "d".repeat(43),
      });
    }
    if (String(url).includes("/token")) {
      const body = JSON.parse(init.body);
      assert.equal(body.deviceCode, "d".repeat(43));
      assert.equal(String(url).includes("deviceCode"), false);
      assert.equal(String(url).includes("?"), false);
      if (!memory.has("approved")) {
        return jsonResponse(400, {
          code: "DEVICE_AUTHORIZATION_PENDING",
          retryable: true,
          status: 400,
          title: "Pending",
        });
      }
      return jsonResponse(200, {
        deviceCredential: "c".repeat(43),
        profile: {
          accountId: "22222222-2222-4222-8222-222222222222",
          displayName: "Host",
          createdAt: "2026-11-10T10:00:00Z",
        },
        expiresAt: "2026-11-24T10:00:00Z",
      });
    }
    if (
      String(url).endsWith("/api/v2/public-rooms") &&
      init.method === "POST"
    ) {
      assert.match(init.headers.get("Authorization"), /^Bearer c{43}$/);
      assert.equal(String(url).includes("c".repeat(43)), false);
      return jsonResponse(201, {
        room: {
          publicRoomId: "33333333-3333-4333-8333-333333333333",
          status: "OPEN",
          memberLimit: 4,
          createdAt: "2026-11-10T10:00:00Z",
          expiresAt: "2026-11-10T13:00:00Z",
        },
        membership: { role: "OWNER", joinedAt: "2026-11-10T10:00:00Z" },
      });
    }
    if (String(url).endsWith("/api/v2/account/device-sessions/revoke")) {
      memory.set("revoked", true);
      return jsonResponse(204);
    }
    throw new Error(`unexpected ${url}`);
  };

  const controller = createDeviceBindingController({
    apiOrigin: "https://app.example.test",
    userDataPath,
    fetchImpl,
    openExternal: async (url) => opened.push(url),
    safeStorageImpl,
  });

  const started = await controller.start();
  assert.equal(started.userCode, "ABCD-EFGH");
  assert.equal(Object.hasOwn(started, "deviceCode"), false);
  await controller.openVerification();
  assert.deepEqual(opened, [
    "https://app.example.test/internet/link#binding=11111111-1111-4111-8111-111111111111",
  ]);

  const pending = await controller.pollOnce();
  assert.equal(pending.status, "pending");
  memory.set("approved", true);
  const bound = await controller.pollOnce();
  assert.equal(bound.status, "bound");
  assert.equal(bound.profile.displayName, "Host");
  assert.equal(Object.hasOwn(bound, "deviceCredential"), false);

  const room = await controller.createPublicRoom({
    expiresInMinutes: 180,
    idempotencyKey: "desktop-room-key-123456",
  });
  assert.equal(room.room.publicRoomId, "33333333-3333-4333-8333-333333333333");

  const stored = await readFile(controller._storagePath);
  assert.match(stored.toString("utf8"), /^enc:/);
  assert.match(stored.toString("utf8"), /c{43}/);
  assert.equal((await controller.status()).bound, true);

  controller.cancel();
  await assert.rejects(() => controller.pollOnce());

  await controller.clear();
  assert.equal(memory.get("revoked"), true);
  assert.equal((await controller.status()).bound, false);
  await rm(userDataPath, { recursive: true, force: true });
});

test("rejects verification path prefix attacks and keeps local credential after failed revoke", async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), "spectemus-binding-"));
  let revokeStatus = 500;
  const opened = [];
  const safeStorageImpl = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`enc:${value}`, "utf8"),
    decryptString: (buffer) => Buffer.from(buffer).toString("utf8").slice(4),
  };

  const pathAttack = createDeviceBindingController({
    apiOrigin: "https://app.example.test",
    userDataPath,
    fetchImpl: async () =>
      jsonResponse(201, {
        bindingId: "11111111-1111-4111-8111-111111111111",
        userCode: "ABCD-EFGH",
        verificationUri: "https://app.example.test/internet/link/extra",
        expiresAt: new Date(fixtureNow + 60_000).toISOString(),
        intervalSeconds: 1,
        deviceCode: "d".repeat(43),
      }),
    openExternal: async (url) => opened.push(url),
    safeStorageImpl,
  });
  await assert.rejects(() => pathAttack.start());
  assert.deepEqual(opened, []);

  const controller = createDeviceBindingController({
    apiOrigin: "https://app.example.test",
    userDataPath,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/api/v2/auth/device-bindings")) {
        return jsonResponse(201, {
          bindingId: "11111111-1111-4111-8111-111111111111",
          userCode: "ABCD-EFGH",
          verificationUri:
            "https://app.example.test/internet/link#binding=11111111-1111-4111-8111-111111111111",
          expiresAt: new Date(fixtureNow + 60_000).toISOString(),
          intervalSeconds: 1,
          deviceCode: "d".repeat(43),
        });
      }
      if (String(url).includes("/token")) {
        return jsonResponse(200, {
          deviceCredential: "c".repeat(43),
          profile: {
            accountId: "22222222-2222-4222-8222-222222222222",
            displayName: "Host",
            createdAt: "2026-11-10T10:00:00Z",
          },
          expiresAt: "2026-11-24T10:00:00Z",
        });
      }
      if (String(url).endsWith("/api/v2/account/device-sessions/revoke")) {
        return jsonResponse(revokeStatus, {
          code: "TEMPORARY",
          status: revokeStatus,
          title: "Temporary",
        });
      }
      throw new Error(`unexpected ${url}`);
    },
    openExternal: async () => undefined,
    safeStorageImpl,
  });

  await controller.start();
  await controller.pollOnce();
  assert.equal((await controller.status()).bound, true);
  await assert.rejects(() => controller.clear());
  assert.equal((await controller.status()).bound, true);

  revokeStatus = 204;
  await controller.clear();
  assert.equal((await controller.status()).bound, false);
  await rm(userDataPath, { recursive: true, force: true });
});

test("mints public LiveKit token via Bearer without exposing device credential to renderer", async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), "spectemus-binding-"));
  const publicRoomId = "33333333-3333-4333-8333-333333333333";
  const liveKitToken = "header.payload.signature-value-livekit";
  const safeStorageImpl = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`enc:${value}`, "utf8"),
    decryptString: (buffer) => Buffer.from(buffer).toString("utf8").slice(4),
  };
  const fetchImpl = async (url, init = {}) => {
    if (
      String(url).endsWith("/api/v2/auth/device-bindings") &&
      init.method === "POST"
    ) {
      return jsonResponse(201, {
        bindingId: "11111111-1111-4111-8111-111111111111",
        userCode: "ABCD-EFGH",
        verificationUri:
          "https://app.example.test/internet/link#binding=11111111-1111-4111-8111-111111111111",
        expiresAt: new Date(fixtureNow + 60_000).toISOString(),
        intervalSeconds: 1,
        deviceCode: "d".repeat(43),
      });
    }
    if (String(url).includes("/token")) {
      return jsonResponse(200, {
        deviceCredential: "c".repeat(43),
        profile: {
          accountId: "22222222-2222-4222-8222-222222222222",
          displayName: "Host",
          createdAt: "2026-11-10T10:00:00Z",
        },
        expiresAt: "2026-11-24T10:00:00Z",
      });
    }
    if (
      String(url).endsWith(
        `/api/v2/public-rooms/${publicRoomId}/livekit-token`,
      ) &&
      init.method === "POST"
    ) {
      assert.match(init.headers.get("Authorization"), /^Bearer c{43}$/);
      assert.equal(String(url).includes("/api/v1/"), false);
      assert.equal(String(url).includes("c".repeat(43)), false);
      return jsonResponse(200, {
        token: liveKitToken,
        liveKitUrl: "wss://rtc.example.test",
        roomName: "r".repeat(43),
        participantId: "44444444-4444-4444-8444-444444444444",
        participantIdentity: "p".repeat(43),
        role: "HOST",
        canPublish: true,
        canPublishData: true,
        expiresAt: "2026-11-10T10:05:00Z",
        deviceCredential: "must-not-leak",
        apiOrigin: "https://evil.example.test",
      });
    }
    throw new Error(`unexpected ${url}`);
  };

  const controller = createDeviceBindingController({
    apiOrigin: "https://app.example.test",
    userDataPath,
    fetchImpl,
    openExternal: async () => undefined,
    safeStorageImpl,
  });

  await controller.start();
  await controller.pollOnce();

  await assert.rejects(() => controller.mintPublicLiveKitToken("bad-id"));
  const minted = await controller.mintPublicLiveKitToken(publicRoomId);
  assert.equal(minted.token, liveKitToken);
  assert.equal(minted.liveKitUrl, "wss://rtc.example.test");
  assert.equal(minted.role, "HOST");
  assert.equal(Object.hasOwn(minted, "deviceCredential"), false);
  assert.equal(Object.hasOwn(minted, "apiOrigin"), false);

  await controller.clear({ revokeRemote: false });
  await rm(userDataPath, { recursive: true, force: true });
});

test("mint throws 401/404/429 as plain problems for IPC envelope wrapping", async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), "spectemus-binding-"));
  const publicRoomId = "33333333-3333-4333-8333-333333333333";
  let liveKitStatus = 200;
  let liveKitBody = {
    token: "header.payload.signature-value-livekit",
    liveKitUrl: "wss://rtc.example.test",
    roomName: "r".repeat(43),
    participantId: "44444444-4444-4444-8444-444444444444",
    participantIdentity: "p".repeat(43),
    role: "HOST",
    canPublish: true,
    canPublishData: true,
    expiresAt: "2026-11-10T10:05:00Z",
  };
  const safeStorageImpl = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`enc:${value}`, "utf8"),
    decryptString: (buffer) => Buffer.from(buffer).toString("utf8").slice(4),
  };
  const controller = createDeviceBindingController({
    apiOrigin: "https://app.example.test",
    userDataPath,
    fetchImpl: async (url, init = {}) => {
      if (
        String(url).endsWith("/api/v2/auth/device-bindings") &&
        init.method === "POST"
      ) {
        return jsonResponse(201, {
          bindingId: "11111111-1111-4111-8111-111111111111",
          userCode: "ABCD-EFGH",
          verificationUri:
            "https://app.example.test/internet/link#binding=11111111-1111-4111-8111-111111111111",
          expiresAt: new Date(fixtureNow + 60_000).toISOString(),
          intervalSeconds: 1,
          deviceCode: "d".repeat(43),
        });
      }
      if (String(url).includes("/token")) {
        return jsonResponse(200, {
          deviceCredential: "c".repeat(43),
          profile: {
            accountId: "22222222-2222-4222-8222-222222222222",
            displayName: "Host",
            createdAt: "2026-11-10T10:00:00Z",
          },
          expiresAt: "2026-11-24T10:00:00Z",
        });
      }
      if (
        String(url).endsWith(
          `/api/v2/public-rooms/${publicRoomId}/livekit-token`,
        ) &&
        init.method === "POST"
      ) {
        return jsonResponse(liveKitStatus, liveKitBody);
      }
      throw new Error(`unexpected ${url}`);
    },
    openExternal: async () => undefined,
    safeStorageImpl,
  });

  await controller.start();
  await controller.pollOnce();

  const cases = [
    {
      status: 401,
      code: "ACCOUNT_REQUIRED",
      title: "Нужен вход",
      retryable: false,
    },
    {
      status: 404,
      code: "MEMBERSHIP_REQUIRED",
      title: "Комната недоступна",
      retryable: false,
    },
    {
      status: 429,
      code: "RATE_LIMITED",
      title: "Слишком много попыток",
      retryable: true,
    },
  ];

  for (const item of cases) {
    liveKitStatus = item.status;
    liveKitBody = {
      code: item.code,
      status: item.status,
      title: item.title,
      retryable: item.retryable,
    };
    await assert.rejects(
      () => controller.mintPublicLiveKitToken(publicRoomId),
      (error) => {
        assert.equal(error instanceof Error, false);
        assert.equal(error.name, "ApiProblemError");
        assert.equal(error.status, item.status);
        assert.equal(error.code, item.code);
        assert.equal(error.title, item.title);
        assert.equal(error.retryable, item.retryable);
        assert.equal(Object.hasOwn(error, "deviceCredential"), false);
        return true;
      },
    );
  }

  await controller.clear({ revokeRemote: false });
  await assert.rejects(
    () => controller.mintPublicLiveKitToken(publicRoomId),
    (error) => {
      assert.equal(error instanceof Error, false);
      assert.equal(error.name, "ApiProblemError");
      assert.equal(error.code, "ACCOUNT_REQUIRED");
      assert.equal(error.status, 401);
      assert.equal(error.retryable, false);
      return true;
    },
  );

  // Same path as ipcMain.handle: resolved envelope + structured clone, not reject.
  liveKitStatus = 401;
  liveKitBody = {
    code: "ACCOUNT_REQUIRED",
    status: 401,
    title: "Нужен вход",
    retryable: false,
  };
  // Re-bind for envelope path after clear above wiped storage.
  const rebound = createDeviceBindingController({
    apiOrigin: "https://app.example.test",
    userDataPath,
    fetchImpl: async (url, init = {}) => {
      if (
        String(url).endsWith("/api/v2/auth/device-bindings") &&
        init.method === "POST"
      ) {
        return jsonResponse(201, {
          bindingId: "11111111-1111-4111-8111-111111111111",
          userCode: "ABCD-EFGH",
          verificationUri:
            "https://app.example.test/internet/link#binding=11111111-1111-4111-8111-111111111111",
          expiresAt: new Date(fixtureNow + 60_000).toISOString(),
          intervalSeconds: 1,
          deviceCode: "d".repeat(43),
        });
      }
      if (String(url).includes("/token")) {
        return jsonResponse(200, {
          deviceCredential: "c".repeat(43),
          profile: {
            accountId: "22222222-2222-4222-8222-222222222222",
            displayName: "Host",
            createdAt: "2026-11-10T10:00:00Z",
          },
          expiresAt: "2026-11-24T10:00:00Z",
        });
      }
      if (
        String(url).endsWith(
          `/api/v2/public-rooms/${publicRoomId}/livekit-token`,
        )
      ) {
        return jsonResponse(liveKitStatus, liveKitBody);
      }
      throw new Error(`unexpected ${url}`);
    },
    openExternal: async () => undefined,
    safeStorageImpl,
  });
  await rebound.start();
  await rebound.pollOnce();
  for (const item of cases) {
    liveKitStatus = item.status;
    liveKitBody = {
      code: item.code,
      status: item.status,
      title: item.title,
      retryable: item.retryable,
    };
    const cloned = structuredClone(
      await runAsIpcResult(() => rebound.mintPublicLiveKitToken(publicRoomId)),
    );
    assert.equal(cloned.ok, false);
    assert.equal(cloned.problem.code, item.code);
    assert.equal(cloned.problem.status, item.status);
    assert.equal(cloned.problem.retryable, item.retryable);
  }

  await rebound.clear({ revokeRemote: false });
  await rm(userDataPath, { recursive: true, force: true });
});

test("treats expired stored credential as unbound", async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), "spectemus-binding-"));
  let nowMs = Date.parse("2026-11-10T10:30:00Z");
  const safeStorageImpl = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`enc:${value}`, "utf8"),
    decryptString: (buffer) => Buffer.from(buffer).toString("utf8").slice(4),
  };
  const controller = createDeviceBindingController({
    apiOrigin: "https://app.example.test",
    userDataPath,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/api/v2/auth/device-bindings")) {
        return jsonResponse(201, {
          bindingId: "11111111-1111-4111-8111-111111111111",
          userCode: "ABCD-EFGH",
          verificationUri:
            "https://app.example.test/internet/link#binding=11111111-1111-4111-8111-111111111111",
          expiresAt: new Date(nowMs + 60_000).toISOString(),
          intervalSeconds: 1,
          deviceCode: "d".repeat(43),
        });
      }
      if (String(url).includes("/token")) {
        return jsonResponse(200, {
          deviceCredential: "c".repeat(43),
          profile: {
            accountId: "22222222-2222-4222-8222-222222222222",
            displayName: "Host",
            createdAt: "2026-11-10T10:00:00Z",
          },
          expiresAt: "2026-11-10T11:00:00Z",
        });
      }
      throw new Error(`unexpected ${url}`);
    },
    openExternal: async () => undefined,
    safeStorageImpl,
    now: () => nowMs,
  });

  await controller.start();
  await controller.pollOnce();
  assert.equal((await controller.status()).bound, true);
  nowMs = Date.parse("2026-11-10T12:00:00Z");
  assert.equal((await controller.status()).bound, false);
  await rm(userDataPath, { recursive: true, force: true });
});

test("sends only an allowlisted Internet connection event through device Bearer", async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), "spectemus-binding-"));
  const publicRoomId = "33333333-3333-4333-8333-333333333333";
  const deviceCredential = "c".repeat(43);
  const calls = [];
  const safeStorageImpl = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`enc:${value}`, "utf8"),
    decryptString: (buffer) => Buffer.from(buffer).toString("utf8").slice(4),
  };
  await writeFile(
    join(userDataPath, "device-binding.bin"),
    safeStorageImpl.encryptString(
      JSON.stringify({
        apiOrigin: "https://app.example.test",
        deviceCredential,
        expiresAt: "2026-11-24T10:00:00Z",
      }),
    ),
  );
  const controller = createDeviceBindingController({
    apiOrigin: "https://app.example.test",
    userDataPath,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 202 };
    },
    openExternal: async () => undefined,
    safeStorageImpl,
    now: () => Date.parse("2026-11-12T10:00:00Z"),
  });

  await assert.rejects(() =>
    controller.submitPublicConnectionEvent({
      publicRoomId,
      type: "ARBITRARY",
    }),
  );
  await assert.rejects(() =>
    controller.submitPublicConnectionEvent({
      publicRoomId,
      type: "RECONNECTING",
      apiOrigin: "https://evil.example.test",
    }),
  );
  assert.equal(calls.length, 0);

  assert.deepEqual(
    await controller.submitPublicConnectionEvent({
      publicRoomId,
      type: "RECONNECTING",
    }),
    { accepted: true },
  );
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    `https://app.example.test/api/v2/public-rooms/${publicRoomId}/connection-telemetry`,
  );
  assert.equal(
    calls[0].init.headers.get("Authorization"),
    `Bearer ${deviceCredential}`,
  );
  assert.equal(calls[0].init.body, JSON.stringify({ type: "RECONNECTING" }));
  assert.equal(calls[0].init.body.includes(deviceCredential), false);
  assert.equal(calls[0].url.includes(deviceCredential), false);

  await controller.clear({ revokeRemote: false });
  await assert.rejects(() =>
    controller.submitPublicConnectionEvent({
      publicRoomId,
      type: "RECONNECTED",
    }),
  );
  assert.equal(calls.length, 1);
  await rm(userDataPath, { recursive: true, force: true });
});

test("changed packaged origin cannot reuse an old device credential", async () => {
  const userDataPath = await mkdtemp(
    join(tmpdir(), "spectemus-binding-origin-"),
  );
  const requests = [];
  const oldOrigin = "https://old.spectemus.org";
  const safeStorageImpl = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value, "utf8"),
    decryptString: (buffer) => buffer.toString("utf8"),
  };
  try {
    await writeFile(
      join(userDataPath, "device-binding.bin"),
      safeStorageImpl.encryptString(
        JSON.stringify({
          deviceCredential: "c".repeat(43),
          apiOrigin: oldOrigin,
          expiresAt: new Date(fixtureNow + 60_000).toISOString(),
          profile: {
            accountId: "11111111-1111-4111-8111-111111111111",
            displayName: "Host",
          },
        }),
      ),
    );
    const controller = createDeviceBindingController({
      apiOrigin: "https://new.spectemus.org",
      userDataPath,
      safeStorageImpl,
      openExternal: async () => {},
      fetchImpl: async (url) => {
        requests.push(String(url));
        return jsonResponse(204);
      },
    });
    assert.deepEqual(await controller.status(), {
      bound: false,
      requiresRevoke: true,
    });
    await assert.rejects(() => controller.start(), {
      code: "DEVICE_ORIGIN_CHANGED",
    });
    await assert.rejects(
      () => controller.createPublicRoom({ expiresInMinutes: 180 }),
      {
        code: "ACCOUNT_REQUIRED",
      },
    );
    assert.deepEqual(requests, []);
    assert.deepEqual(await controller.clear(), { bound: false });
    assert.deepEqual(requests, [
      `${oldOrigin}/api/v2/account/device-sessions/revoke`,
    ]);
  } finally {
    await rm(userDataPath, { recursive: true, force: true });
  }
});

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}
