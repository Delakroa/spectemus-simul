import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  createCipheriv,
  createDecipheriv,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect, promisify } from "node:util";
import test from "node:test";

import { createTestCertificate } from "../test-support/direct-certificates.mjs";
import {
  createDirectHostIdentity,
  restoreDirectHostIdentity,
  parseDirectInvitation,
} from "./direct-invite.mjs";
import {
  createDirectSecurityStore,
  DirectStorageError,
  MAX_DIRECT_STORE_BYTES,
  MAX_DIRECT_TRUSTED_HOSTS,
} from "./direct-security-store.mjs";

const TLS = await createTestCertificate();
const NOW = Math.floor(Date.now() / 1000) * 1000;
const clock = () => NOW;
const ID = randomBytes(16).toString("base64url");
const OTHER_ID = randomBytes(16).toString("base64url");

// Test adapter only: real authenticated encryption with an ephemeral process key.
function safeStorage(master = randomBytes(32)) {
  let rotate = false;
  return {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    markForRotation: () => {
      rotate = true;
    },
    async encryptStringAsync(text) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", master, iv);
      const bytes = Buffer.concat([
        cipher.update(text, "utf8"),
        cipher.final(),
      ]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    async decryptStringAsync(bytes) {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        master,
        bytes.subarray(0, 12),
      );
      decipher.setAuthTag(bytes.subarray(12, 28));
      const result = Buffer.concat([
        decipher.update(bytes.subarray(28)),
        decipher.final(),
      ]).toString("utf8");
      const shouldReEncrypt = rotate;
      rotate = false;
      return { result, shouldReEncrypt };
    },
  };
}
async function fixture(t, options = {}, dependencies = {}) {
  const path = await fs.mkdtemp(join(tmpdir(), "spectemus-identity-test-"));
  t.after(() => fs.rm(path, { recursive: true, force: true }));
  const storage = options.safeStorageImpl ?? safeStorage();
  const config = {
    userDataPath: path,
    safeStorageImpl: storage,
    platform: "darwin",
    ...options,
  };
  return {
    path,
    storage,
    config,
    store: createDirectSecurityStore(config, dependencies),
    directory: join(path, "direct-security"),
    statePath: join(path, "direct-security", "state.bin"),
    anchorPath: join(path, "direct-security", "identity.anchor"),
  };
}
function issued(identity = createDirectHostIdentity(), lifetimeSeconds = 600) {
  return identity.createInvitation(
    {
      roomId: "r".repeat(22),
      endpoint: { address: "1.1.1.1", port: 9443 },
      tlsCertificate: TLS.certificate,
      lifetimeSeconds,
    },
    { now: clock },
  );
}
function verified(identity) {
  return parseDirectInvitation(issued(identity).getLinkForSharing(), {
    now: clock,
  });
}
async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}
async function bytes(path) {
  return fs.readFile(path);
}

test("Ed25519 identity can be restored without changing its signing fingerprint", () => {
  const original = createDirectHostIdentity();
  const secret = original.exportPrivateKeyForStorage();
  const restored = restoreDirectHostIdentity(secret);
  secret.fill(0);
  assert.deepEqual(restored.summary(), original.summary());
  assert.equal(
    parseDirectInvitation(issued(restored).getLinkForSharing(), {
      now: clock,
      expectedHostFingerprint: original.summary().hostFingerprint,
    }).summary().trust,
    "KNOWN_HOST_KEY_MATCHED",
  );
  for (const identity of [original, restored]) {
    const raw = identity.exportPrivateKeyForStorage();
    const text =
      JSON.stringify(identity) +
      inspect(identity, { showHidden: true }) +
      JSON.stringify(structuredClone(identity));
    assert.equal(text.includes(raw.toString("base64url")), false);
    raw.fill(0);
    assert.throws(() => new identity.constructor(null), {
      code: "DIRECT_INVITE_INVALID",
    });
  }
});

test("private identity import rejects public, malformed, aliased or other key types", () => {
  const x = generateKeyPairSync("x25519").privateKey.export({
    format: "der",
    type: "pkcs8",
  });
  const original = createDirectHostIdentity().exportPrivateKeyForStorage();
  for (const bad of [
    null,
    {},
    "private",
    original.toString("base64url"),
    Buffer.alloc(48),
    x,
    Buffer.concat([original, Buffer.from([0])]),
  ])
    assert.throws(() => restoreDirectHostIdentity(bad), {
      code: "DIRECT_INVITE_INVALID",
    });
  original.fill(0);
  x.fill(0);
});

test("fresh store survives a new instance and preserves signatures after restart", async (t) => {
  const f = await fixture(t);
  const first = await f.store.loadOrCreateHostIdentity();
  const second = await createDirectSecurityStore(
    f.config,
  ).loadOrCreateHostIdentity();
  assert.deepEqual(second.summary(), first.summary());
  assert.equal(
    parseDirectInvitation(issued(second).getLinkForSharing(), {
      now: clock,
      expectedHostFingerprint: first.summary().hostFingerprint,
    }).summary().trust,
    "KNOWN_HOST_KEY_MATCHED",
  );
  assert.equal(
    (await bytes(f.anchorPath)).toString(),
    first.summary().hostFingerprint + "\n",
  );
  assert.deepEqual((await fs.readdir(f.directory)).sort(), [
    "identity.anchor",
    "state.bin",
  ]);
});

test("a fresh Node/Electron process restores the same identity from encrypted disk state", async (t) => {
  const master = randomBytes(32);
  const f = await fixture(t, { safeStorageImpl: safeStorage(master) });
  const identity = await f.store.loadOrCreateHostIdentity();
  const script = `import {createCipheriv,createDecipheriv,randomBytes} from "node:crypto";
    import {createDirectSecurityStore} from ${JSON.stringify(new URL("./direct-security-store.mjs", import.meta.url).href)};
    const adapter=${safeStorage.toString()};
    const store=createDirectSecurityStore({userDataPath:process.env.SPECTEMUS_TEST_STORE,platform:"darwin",safeStorageImpl:adapter(Buffer.from(process.env.SPECTEMUS_TEST_MASTER,"base64url"))});
    console.log(JSON.stringify((await store.loadOrCreateHostIdentity()).summary()));`;
  const result = await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      env: {
        ...process.env,
        SPECTEMUS_TEST_STORE: f.path,
        SPECTEMUS_TEST_MASTER: master.toString("base64url"),
      },
      timeout: 10000,
    },
  );
  assert.deepEqual(JSON.parse(result.stdout), identity.summary());
  master.fill(0);
});

test("disk and implicit serialization contain no raw private key or trust records", async (t) => {
  const f = await fixture(t);
  const identity = await f.store.loadOrCreateHostIdentity();
  const guest = verified();
  await f.store.confirmHost(ID, guest, { now: clock });
  const secret = identity.exportPrivateKeyForStorage();
  const raw = await bytes(f.statePath);
  const text =
    raw.toString("utf8") +
    JSON.stringify(f.store) +
    inspect(f.store, { showHidden: true }) +
    JSON.stringify(structuredClone(f.store));
  for (const value of [
    secret.toString("base64url"),
    ID,
    guest.summary().hostFingerprint,
    "privateKeyPkcs8",
    f.path,
  ])
    assert.equal(text.includes(value), false);
  assert.equal(raw.includes(secret), false);
  secret.fill(0);
  assert.deepEqual(Reflect.ownKeys(f.store), []);
  assert.equal(Object.isFrozen(f.store), true);
});

test("unavailable, plaintext or unsupported providers cannot create identity files", async (t) => {
  for (const platform of ["linux", "freebsd", "unknown"]) {
    const f = await fixture(t, { platform });
    await expectCode(
      f.store.loadOrCreateHostIdentity(),
      "DIRECT_STORAGE_UNAVAILABLE",
    );
    await assert.rejects(fs.stat(f.directory), { code: "ENOENT" });
  }
  for (const change of [
    { isEncryptionAvailable: () => false },
    { isAsyncEncryptionAvailable: async () => false },
    { encryptStringAsync: undefined },
    { decryptStringAsync: undefined },
    { encryptStringAsync: async (text) => Buffer.from(text) },
    { encryptStringAsync: async () => Buffer.alloc(30) },
  ]) {
    const f = await fixture(t, {
      safeStorageImpl: { ...safeStorage(), ...change },
    });
    await expectCode(
      f.store.loadOrCreateHostIdentity(),
      "DIRECT_STORAGE_UNAVAILABLE",
    );
    await assert.rejects(fs.stat(f.statePath), { code: "ENOENT" });
  }
});

test("temporary OS key denial never resets or overwrites an existing identity", async (t) => {
  const f = await fixture(t);
  const identity = await f.store.loadOrCreateHostIdentity();
  const before = await bytes(f.statePath);
  const denied = createDirectSecurityStore({
    ...f.config,
    safeStorageImpl: {
      ...f.storage,
      decryptStringAsync: async () => {
        throw new Error("OS key locked " + f.path);
      },
    },
  });
  await expectCode(
    denied.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_KEY_UNAVAILABLE",
  );
  assert.deepEqual(await bytes(f.statePath), before);
  assert.deepEqual(
    (await f.store.loadOrCreateHostIdentity()).summary(),
    identity.summary(),
  );
});

test("wrong OS wrapping key is reported safely without automatic regeneration", async (t) => {
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const before = await bytes(f.statePath);
  await expectCode(
    createDirectSecurityStore({
      ...f.config,
      safeStorageImpl: safeStorage(),
    }).loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_KEY_UNAVAILABLE",
  );
  assert.deepEqual(await bytes(f.statePath), before);
});

test("corrupted GCM tag, ciphertext, nonce or envelope never replaces saved state", async (t) => {
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const before = await bytes(f.statePath);
  const original = JSON.parse(before);
  const variants = [
    Buffer.from("not json"),
    Buffer.alloc(0),
    Buffer.alloc(MAX_DIRECT_STORE_BYTES + 1),
    Buffer.from(JSON.stringify({ ...original, schemaVersion: 2 }) + "\n"),
    Buffer.from(JSON.stringify({ ...original, extra: true }) + "\n"),
  ];
  for (const field of ["tag", "ciphertext", "nonce"]) {
    const copy = { ...original };
    const value = Buffer.from(copy[field], "base64url");
    value[0] ^= 1;
    copy[field] = value.toString("base64url");
    variants.push(Buffer.from(JSON.stringify(copy) + "\n"));
  }
  for (const value of variants) {
    await fs.writeFile(f.statePath, value, { mode: 0o600 });
    await expectCode(
      f.store.loadOrCreateHostIdentity(),
      "DIRECT_STORAGE_CORRUPT",
    );
    assert.deepEqual(await bytes(f.statePath), value);
  }
  await fs.writeFile(f.statePath, before, { mode: 0o600 });
});

test("authenticated but malformed inner payloads are rejected rather than repaired", async (t) => {
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const original = await bytes(f.statePath);
  const outer = JSON.parse(original);
  const opened = await f.storage.decryptStringAsync(
    Buffer.from(outer.wrappedKey, "base64url"),
  );
  const key = Buffer.from(
    opened.result.slice(opened.result.lastIndexOf(":") + 1),
    "base64url",
  );
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(outer.nonce, "base64url"),
  );
  decipher.setAAD(Buffer.from(outer.purpose));
  decipher.setAuthTag(Buffer.from(outer.tag, "base64url"));
  const payload = JSON.parse(
    Buffer.concat([
      decipher.update(Buffer.from(outer.ciphertext, "base64url")),
      decipher.final(),
    ]).toString(),
  );
  for (const changed of [
    { ...payload, schemaVersion: 2 },
    { ...payload, purpose: "different" },
    { ...payload, role: "HOST" },
    { ...payload, hostFingerprint: randomBytes(32).toString("base64url") },
    { ...payload, privateKeyPkcs8: randomBytes(48).toString("base64url") },
    { ...payload, trustedHosts: [{ peerId: ID, hostFingerprint: "bad" }] },
    {
      ...payload,
      trustedHosts: [
        { peerId: ID, hostFingerprint: payload.hostFingerprint },
        { peerId: ID, hostFingerprint: payload.hostFingerprint },
      ],
    },
  ]) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(outer.purpose));
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(changed)),
      cipher.final(),
    ]);
    const value = Buffer.from(
      JSON.stringify({
        ...outer,
        nonce: nonce.toString("base64url"),
        tag: cipher.getAuthTag().toString("base64url"),
        ciphertext: ciphertext.toString("base64url"),
      }) + "\n",
    );
    await fs.writeFile(f.statePath, value, { mode: 0o600 });
    await expectCode(
      f.store.loadOrCreateHostIdentity(),
      "DIRECT_STORAGE_CORRUPT",
    );
    assert.deepEqual(await bytes(f.statePath), value);
  }
  key.fill(0);
});

test("a different valid encrypted identity cannot replace an existing anchored host", async (t) => {
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const other = await fixture(t, { safeStorageImpl: f.storage });
  await other.store.loadOrCreateHostIdentity();
  await fs.writeFile(f.statePath, await bytes(other.statePath), {
    mode: 0o600,
  });
  await expectCode(
    f.store.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_CORRUPT",
  );
});

test("lost encrypted state with a surviving anchor cannot silently create a new host", async (t) => {
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const anchor = await bytes(f.anchorPath);
  await fs.rm(f.statePath);
  await expectCode(
    f.store.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_IDENTITY_MISSING",
  );
  assert.deepEqual(await bytes(f.anchorPath), anchor);
  await assert.rejects(fs.stat(f.statePath), { code: "ENOENT" });
});

test("missing anchor can be recovered only from the same valid encrypted identity", async (t) => {
  const f = await fixture(t);
  const identity = await f.store.loadOrCreateHostIdentity();
  const before = await bytes(f.statePath);
  await fs.rm(f.anchorPath);
  assert.deepEqual(
    (await f.store.loadOrCreateHostIdentity()).summary(),
    identity.summary(),
  );
  assert.deepEqual(await bytes(f.statePath), before);
  assert.equal(
    (await bytes(f.anchorPath)).toString(),
    identity.summary().hostFingerprint + "\n",
  );
});

test("mismatched and non-ASCII anchors fail closed without repair", async (t) => {
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const anchor = await bytes(f.anchorPath);
  const high = Buffer.from(anchor);
  for (let i = 0; i < high.length; i++) high[i] |= 128;
  for (const value of [
    Buffer.from(randomBytes(32).toString("base64url") + "\n"),
    high,
    Buffer.alloc(0),
  ]) {
    await fs.writeFile(f.anchorPath, value, { mode: 0o600 });
    await expectCode(
      f.store.loadOrCreateHostIdentity(),
      "DIRECT_STORAGE_CORRUPT",
    );
    assert.deepEqual(await bytes(f.anchorPath), value);
  }
});

test("explicit confirmation survives restart and known peers reject full-link replacement", async (t) => {
  const f = await fixture(t);
  const host = createDirectHostIdentity();
  const invitation = verified(host);
  const entry = await f.store.confirmHost(ID, invitation, { now: clock });
  const restarted = createDirectSecurityStore(f.config);
  const link = issued(host).getLinkForSharing();
  assert.equal(
    (await restarted.parseInvitationForPeer(ID, link, { now: clock })).summary()
      .trust,
    "KNOWN_HOST_KEY_MATCHED",
  );
  await expectCode(
    restarted.parseInvitationForPeer(ID, issued().getLinkForSharing(), {
      now: clock,
    }),
    "DIRECT_HOST_KEY_MISMATCH",
  );
  await expectCode(
    restarted.confirmHost(ID, verified(), { now: clock }),
    "DIRECT_HOST_KEY_MISMATCH",
  );
  assert.deepEqual(await restarted.listTrustedHosts(), [entry]);
});

test("unknown local peer never falls back to unconfirmed first-use trust", async (t) => {
  const f = await fixture(t);
  await expectCode(
    f.store.parseInvitationForPeer(ID, issued().getLinkForSharing(), {
      now: clock,
    }),
    "DIRECT_STORAGE_TRUST_REQUIRED",
  );
  assert.deepEqual(await f.store.listTrustedHosts(), []);
});

test("confirmation requires a current parser-issued invitation, not a forged DTO", async (t) => {
  const f = await fixture(t);
  const invitation = verified();
  for (const bad of [
    null,
    {},
    invitation.summary(),
    Object.create(Object.getPrototypeOf(invitation)),
  ])
    await expectCode(
      f.store.confirmHost(ID, bad, { now: clock }),
      "DIRECT_STORAGE_INVALID_INPUT",
    );
  await expectCode(
    f.store.confirmHost(ID, invitation, { now: () => NOW + 600000 }),
    "DIRECT_INVITE_EXPIRED",
  );
  assert.deepEqual(await f.store.listTrustedHosts(), []);
});

test("repeated confirmation is idempotent and explicit forget removes only its peer", async (t) => {
  const f = await fixture(t);
  const invitation = verified();
  await f.store.confirmHost(ID, invitation, { now: clock });
  await f.store.confirmHost(OTHER_ID, verified(), { now: clock });
  const before = await bytes(f.statePath);
  await f.store.confirmHost(ID, invitation, { now: clock });
  assert.deepEqual(await bytes(f.statePath), before);
  await f.store.forgetHost(ID);
  assert.equal((await f.store.listTrustedHosts()).length, 1);
  await expectCode(
    f.store.parseInvitationForPeer(ID, issued().getLinkForSharing(), {
      now: clock,
    }),
    "DIRECT_STORAGE_TRUST_REQUIRED",
  );
  const after = await bytes(f.statePath);
  await f.store.forgetHost(ID);
  assert.deepEqual(await bytes(f.statePath), after);
});

test("concurrent controllers share one initial identity and do not lose trust updates", async (t) => {
  const f = await fixture(t);
  const controllers = Array.from({ length: 12 }, () =>
    createDirectSecurityStore(f.config),
  );
  const identities = await Promise.all(
    controllers.map((store) => store.loadOrCreateHostIdentity()),
  );
  assert.equal(
    new Set(identities.map((x) => x.summary().hostFingerprint)).size,
    1,
  );
  const ids = controllers.map(() => randomBytes(16).toString("base64url"));
  const invitation = verified();
  await Promise.all(
    controllers.map((store, i) =>
      store.confirmHost(ids[i], invitation, { now: clock }),
    ),
  );
  assert.deepEqual(
    new Set((await f.store.listTrustedHosts()).map((x) => x.peerId)),
    new Set(ids),
  );
});

test("provider key rotation re-encrypts data without rotating host identity or trust", async (t) => {
  const f = await fixture(t);
  const identity = await f.store.loadOrCreateHostIdentity();
  await f.store.confirmHost(ID, verified(), { now: clock });
  const before = await bytes(f.statePath);
  f.storage.markForRotation();
  assert.deepEqual(
    (await f.store.loadOrCreateHostIdentity()).summary(),
    identity.summary(),
  );
  assert.notDeepEqual(await bytes(f.statePath), before);
  assert.equal((await f.store.listTrustedHosts()).length, 1);
});

test("write failure before atomic replace preserves the previous encrypted state", async (t) => {
  const f = await fixture(t);
  const identity = await f.store.loadOrCreateHostIdentity();
  const before = await bytes(f.statePath);
  const broken = createDirectSecurityStore(f.config, {
    fsImpl: {
      ...fs,
      rename: async () => {
        throw new Error("ENOSPC " + f.path);
      },
    },
  });
  await expectCode(
    broken.confirmHost(ID, verified(), { now: clock }),
    "DIRECT_STORAGE_WRITE_FAILED",
  );
  assert.deepEqual(await bytes(f.statePath), before);
  assert.deepEqual(
    (await f.store.loadOrCreateHostIdentity()).summary(),
    identity.summary(),
  );
  assert.deepEqual(await f.store.listTrustedHosts(), []);
  assert.deepEqual((await fs.readdir(f.directory)).sort(), [
    "identity.anchor",
    "state.bin",
  ]);
});

test("initial publish error cannot return an identity that was not durably stored", async (t) => {
  const f = await fixture(
    t,
    {},
    {
      fsImpl: {
        ...fs,
        link: async () => {
          throw new Error("disk write failed");
        },
      },
    },
  );
  await expectCode(
    f.store.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_WRITE_FAILED",
  );
  assert.deepEqual(await fs.readdir(f.directory), []);
});

test("failed fsync leaves the previous file intact and cleans its encrypted temporary file", async (t) => {
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const before = await bytes(f.statePath);
  const broken = createDirectSecurityStore(f.config, {
    fsImpl: {
      ...fs,
      open: async (path, ...rest) => {
        const handle = await fs.open(path, ...rest);
        if (path.includes(".tmp-"))
          return {
            writeFile: (data) => handle.writeFile(data),
            sync: async () => {
              throw new Error("fsync failed");
            },
            close: () => handle.close(),
          };
        return handle;
      },
    },
  });
  await expectCode(
    broken.confirmHost(ID, verified(), { now: clock }),
    "DIRECT_STORAGE_WRITE_FAILED",
  );
  assert.deepEqual(await bytes(f.statePath), before);
  assert.deepEqual((await fs.readdir(f.directory)).sort(), [
    "identity.anchor",
    "state.bin",
  ]);
});

test("initial no-clobber publication loads the winner instead of its unused generated identity", async (t) => {
  const winner = await fixture(t);
  const expected = await winner.store.loadOrCreateHostIdentity();
  const winningBytes = await bytes(winner.statePath);
  const f = await fixture(t, { safeStorageImpl: winner.storage });
  const racing = createDirectSecurityStore(f.config, {
    fsImpl: {
      ...fs,
      link: async (source, target) => {
        if (target === f.statePath) {
          await fs.writeFile(target, winningBytes, { mode: 0o600, flag: "wx" });
          const error = new Error("exists");
          error.code = "EEXIST";
          throw error;
        }
        return fs.link(source, target);
      },
    },
  });
  assert.deepEqual(
    (await racing.loadOrCreateHostIdentity()).summary(),
    expected.summary(),
  );
});

test("POSIX file symlinks are rejected without touching targets", async (t) => {
  if (process.platform === "win32") {
    t.skip("File symlinks require optional Windows developer privileges");
    return;
  }
  for (const name of ["state.bin", "identity.anchor"]) {
    const f = await fixture(t);
    await f.store.loadOrCreateHostIdentity();
    const path = join(f.directory, name);
    const target = join(f.path, "outside.bin");
    await fs.writeFile(target, "do not touch", { mode: 0o600 });
    await fs.rm(path);
    await fs.symlink(target, path);
    await expectCode(
      f.store.loadOrCreateHostIdentity(),
      "DIRECT_STORAGE_CORRUPT",
    );
    assert.equal((await bytes(target)).toString(), "do not touch");
  }
});

test("non-regular storage entries are rejected", async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.directory, { mode: 0o700 });
  await fs.mkdir(f.statePath, { mode: 0o700 });
  await expectCode(
    f.store.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_CORRUPT",
  );
});

test("unsafe POSIX permissions fail closed", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX permissions are not a Windows ACL check");
    return;
  }
  for (const target of ["directory", "statePath", "anchorPath"]) {
    const f = await fixture(t);
    await f.store.loadOrCreateHostIdentity();
    await fs.chmod(f[target], target === "directory" ? 0o755 : 0o644);
    await expectCode(
      f.store.loadOrCreateHostIdentity(),
      "DIRECT_STORAGE_CORRUPT",
    );
  }
});

test("symlink or junction store directory fails closed without writing its target", async (t) => {
  const f = await fixture(t);
  const target = join(f.path, "outside");
  await fs.mkdir(target, { mode: 0o700 });
  await fs.symlink(
    target,
    f.directory,
    process.platform === "win32" ? "junction" : "dir",
  );
  await expectCode(
    f.store.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_CORRUPT",
  );
  assert.deepEqual(await fs.readdir(target), []);
});

test("foreign POSIX ownership is rejected even with private mode bits", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX owner validation");
    return;
  }
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const foreign = createDirectSecurityStore(f.config, {
    fsImpl: {
      ...fs,
      lstat: async (path) => {
        const info = await fs.lstat(path);
        if (path === f.statePath) info.uid += 1;
        return info;
      },
    },
  });
  await expectCode(
    foreign.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_CORRUPT",
  );
});

test("read failure is not treated as an absent file and cannot regenerate identity", async (t) => {
  const f = await fixture(t);
  await f.store.loadOrCreateHostIdentity();
  const before = await bytes(f.statePath);
  const broken = createDirectSecurityStore(f.config, {
    fsImpl: {
      ...fs,
      open: async (path, ...rest) => {
        if (path === f.statePath) {
          const error = new Error("unreadable " + path);
          error.code = "EACCES";
          throw error;
        }
        return fs.open(path, ...rest);
      },
    },
  });
  await expectCode(
    broken.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_READ_FAILED",
  );
  assert.deepEqual(await bytes(f.statePath), before);
});

test("partial reads are completed and a disappeared existing inode is not an absent installation", async (t) => {
  const f = await fixture(t);
  const identity = await f.store.loadOrCreateHostIdentity();
  const partial = createDirectSecurityStore(f.config, {
    fsImpl: {
      ...fs,
      open: async (path, ...rest) => {
        const handle = await fs.open(path, ...rest);
        if (path !== f.statePath) return handle;
        return {
          stat: () => handle.stat(),
          read: (buffer, offset, length, position) =>
            handle.read(buffer, offset, Math.min(length, 32), position),
          close: () => handle.close(),
        };
      },
    },
  });
  assert.deepEqual(
    (await partial.loadOrCreateHostIdentity()).summary(),
    identity.summary(),
  );
  const disappeared = createDirectSecurityStore(f.config, {
    fsImpl: {
      ...fs,
      open: async (path, ...rest) => {
        if (path === f.statePath) {
          const error = new Error("gone");
          error.code = "ENOENT";
          throw error;
        }
        return fs.open(path, ...rest);
      },
    },
  });
  await expectCode(
    disappeared.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_READ_FAILED",
  );
});

test("timed-out OS crypto cannot publish a late result or poison the operation queue", async (t) => {
  const f = await fixture(t);
  let finish;
  const late = new Promise((resolve) => {
    finish = resolve;
  });
  const blocked = createDirectSecurityStore(
    {
      ...f.config,
      safeStorageImpl: { ...f.storage, encryptStringAsync: () => late },
    },
    { cryptoTimeoutMs: 20 },
  );
  await expectCode(
    blocked.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_UNAVAILABLE",
  );
  finish(Buffer.alloc(50));
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(fs.stat(f.statePath), { code: "ENOENT" });
  assert.ok(await f.store.loadOrCreateHostIdentity());
  const before = await bytes(f.statePath);
  const unreadable = createDirectSecurityStore(
    {
      ...f.config,
      safeStorageImpl: {
        ...f.storage,
        decryptStringAsync: () => new Promise(() => {}),
      },
    },
    { cryptoTimeoutMs: 20 },
  );
  await expectCode(
    unreadable.loadOrCreateHostIdentity(),
    "DIRECT_STORAGE_KEY_UNAVAILABLE",
  );
  assert.deepEqual(await bytes(f.statePath), before);
});

test("native input is closed and errors never echo private paths or crypto details", async (t) => {
  const f = await fixture(t);
  for (const options of [
    null,
    {},
    [],
    { ...f.config, endpoint: "host" },
    { ...f.config, userDataPath: "relative" },
    { ...f.config, userDataPath: "/bad\0path" },
  ])
    assert.throws(() => createDirectSecurityStore(options), {
      code: "DIRECT_STORAGE_INVALID_INPUT",
    });
  for (const id of [null, "short", "A".repeat(21) + "B"]) {
    await expectCode(f.store.forgetHost(id), "DIRECT_STORAGE_INVALID_INPUT");
  }
  for (const settings of [null, [], { expectedHostFingerprint: "x" }])
    await expectCode(
      f.store.confirmHost(ID, verified(), settings),
      "DIRECT_STORAGE_INVALID_INPUT",
    );
  const raw = f.path + " PRIVATE KEY sensitive-seed";
  const broken = createDirectSecurityStore({
    ...f.config,
    safeStorageImpl: {
      ...f.storage,
      encryptStringAsync: async () => {
        throw new Error(raw);
      },
    },
  });
  await assert.rejects(broken.loadOrCreateHostIdentity(), (error) => {
    assert.ok(error instanceof DirectStorageError);
    const text = JSON.stringify(error) + error.message + error.stack;
    assert.equal(text.includes(raw), false);
    assert.equal(text.includes(f.path), false);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("trust count is bounded and overflow leaves all previous records intact", async (t) => {
  const f = await fixture(t);
  const invitation = verified();
  for (let i = 0; i < MAX_DIRECT_TRUSTED_HOSTS; i++) {
    const id = Buffer.alloc(16);
    id.writeUInt32BE(i, 12);
    await f.store.confirmHost(id.toString("base64url"), invitation, {
      now: clock,
    });
  }
  const before = await bytes(f.statePath);
  await expectCode(
    f.store.confirmHost(ID, invitation, { now: clock }),
    "DIRECT_STORAGE_FULL",
  );
  assert.deepEqual(await bytes(f.statePath), before);
  assert.equal(
    (await f.store.listTrustedHosts()).length,
    MAX_DIRECT_TRUSTED_HOSTS,
  );
});
