import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";

import {
  createDirectHostIdentity,
  restoreDirectHostIdentity,
  parseDirectInvitation,
  isVerifiedDirectInvitation,
  DirectInvitationError,
} from "./direct-invite.mjs";

export const MAX_DIRECT_TRUSTED_HOSTS = 128;
export const MAX_DIRECT_STORE_BYTES = 65536;
export const DIRECT_STORAGE_CRYPTO_TIMEOUT_MS = 10000;
const MAX_PLAINTEXT_BYTES = 32768;
const PURPOSE = "spectemus-direct-security.v1";
const KEY_PURPOSE = `${PURPOSE}.key:`;
const AAD = Buffer.from(PURPOSE, "ascii");
const QUEUES = new Map();
const MESSAGES = Object.freeze({
  DIRECT_STORAGE_INVALID_INPUT: "Параметры хранилища недействительны.",
  DIRECT_STORAGE_UNAVAILABLE:
    "Системная защита ключей недоступна. Хранилище не изменено.",
  DIRECT_STORAGE_KEY_UNAVAILABLE:
    "Не удалось открыть ключ хранилища. Проверьте доступ к системному хранилищу. Сохранённые данные не сброшены.",
  DIRECT_STORAGE_READ_FAILED:
    "Не удалось прочитать хранилище ключей. Данные не сброшены.",
  DIRECT_STORAGE_WRITE_FAILED:
    "Не удалось сохранить хранилище ключей. Повторите операцию после проверки диска.",
  DIRECT_STORAGE_CORRUPT:
    "Хранилище ключей повреждено или не совпадает с этой установкой. Автоматический сброс запрещён.",
  DIRECT_STORAGE_IDENTITY_MISSING:
    "Сохранённый ключ хоста отсутствует. Создание нового ключа вместо него запрещено.",
  DIRECT_STORAGE_TRUST_REQUIRED:
    "Этот хост ещё не подтверждён на данном устройстве.",
  DIRECT_STORAGE_FULL: "Достигнут лимит сохранённых ключей хостов.",
});

export class DirectStorageError extends Error {
  constructor(code = "DIRECT_STORAGE_READ_FAILED") {
    const safeCode = Object.hasOwn(MESSAGES, code)
      ? code
      : "DIRECT_STORAGE_READ_FAILED";
    super(MESSAGES[safeCode]);
    this.name = "DirectStorageError";
    this.code = safeCode;
  }
}
const failure = (code = "DIRECT_STORAGE_CORRUPT") => {
  throw new DirectStorageError(code);
};
function safeError(error) {
  try {
    if (error instanceof DirectStorageError)
      return new DirectStorageError(error.code);
    if (error instanceof DirectInvitationError)
      return new DirectInvitationError(error.code);
  } catch {
    /* never expose a malformed native error */
  }
  return new DirectStorageError();
}
function record(value, fields, code = "DIRECT_STORAGE_CORRUPT") {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).length !== fields.length ||
    fields.some((key) => !Object.hasOwn(value, key))
  )
    failure(code);
}
function decode(text, length) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]+$/.test(text)) failure();
  const buffer = Buffer.from(text, "base64url");
  if (
    (length !== undefined && buffer.length !== length) ||
    buffer.toString("base64url") !== text
  ) {
    buffer.fill(0);
    failure();
  }
  return buffer;
}
function peerId(value) {
  try {
    decode(value, 16);
  } catch {
    failure("DIRECT_STORAGE_INVALID_INPUT");
  }
}
async function serialized(path, action) {
  const previous = QUEUES.get(path) ?? Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  QUEUES.set(path, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (QUEUES.get(path) === tail) QUEUES.delete(path);
  }
}

function payloadFor(state) {
  const privateKey = state.identity.exportPrivateKeyForStorage();
  try {
    return Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        purpose: PURPOSE,
        privateKeyPkcs8: privateKey.toString("base64url"),
        hostFingerprint: state.identity.summary().hostFingerprint,
        trustedHosts: [...state.hosts]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([id, fingerprint]) => ({
            peerId: id,
            hostFingerprint: fingerprint,
          })),
      }),
      "utf8",
    );
  } finally {
    privateKey.fill(0);
  }
}
function stateFrom(plain) {
  let privateKey;
  try {
    const value = JSON.parse(plain.toString("utf8"));
    record(value, [
      "schemaVersion",
      "purpose",
      "privateKeyPkcs8",
      "hostFingerprint",
      "trustedHosts",
    ]);
    if (
      value.schemaVersion !== 1 ||
      value.purpose !== PURPOSE ||
      !Array.isArray(value.trustedHosts) ||
      value.trustedHosts.length > MAX_DIRECT_TRUSTED_HOSTS
    )
      failure();
    privateKey = decode(value.privateKeyPkcs8, 48);
    const identity = restoreDirectHostIdentity(privateKey);
    decode(value.hostFingerprint, 32);
    if (identity.summary().hostFingerprint !== value.hostFingerprint) failure();
    const hosts = new Map();
    for (const entry of value.trustedHosts) {
      record(entry, ["peerId", "hostFingerprint"]);
      decode(entry.peerId, 16);
      decode(entry.hostFingerprint, 32);
      if (hosts.has(entry.peerId)) failure();
      hosts.set(entry.peerId, entry.hostFingerprint);
    }
    const state = { identity, hosts };
    const canonical = payloadFor(state);
    try {
      if (!canonical.equals(plain)) failure();
    } finally {
      canonical.fill(0);
    }
    return state;
  } catch {
    failure();
  } finally {
    privateKey?.fill(0);
  }
}

class DirectSecurityStore {
  #directory;
  #storage;
  #platform;
  #fs;
  #cryptoTimeoutMs;
  constructor(directory, storage, platform, io, cryptoTimeoutMs) {
    this.#directory = directory;
    this.#storage = storage;
    this.#platform = platform;
    this.#fs = io;
    this.#cryptoTimeoutMs = cryptoTimeoutMs;
    Object.freeze(this);
  }
  summary() {
    return Object.freeze({ schemaVersion: 1, kind: "DIRECT_SECURITY_STORE" });
  }
  toJSON() {
    return this.summary();
  }
  async #run(action) {
    try {
      return await serialized(this.#directory, async () => {
        await this.#requireStorage();
        await this.#prepareDirectory();
        return action();
      });
    } catch (error) {
      throw safeError(error);
    }
  }
  async #requireStorage() {
    try {
      if (
        !["darwin", "win32"].includes(this.#platform) ||
        this.#storage?.isEncryptionAvailable?.() !== true ||
        (await this.#crypto(() =>
          this.#storage?.isAsyncEncryptionAvailable?.(),
        )) !== true ||
        typeof this.#storage.encryptStringAsync !== "function" ||
        typeof this.#storage.decryptStringAsync !== "function"
      )
        failure("DIRECT_STORAGE_UNAVAILABLE");
    } catch {
      failure("DIRECT_STORAGE_UNAVAILABLE");
    }
  }
  async #crypto(action) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(action),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new DirectStorageError("DIRECT_STORAGE_UNAVAILABLE")),
            this.#cryptoTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  #checkMetadata(info, directory = false) {
    if (
      info.isSymbolicLink() ||
      !(directory ? info.isDirectory() : info.isFile()) ||
      (process.platform !== "win32" &&
        ((info.mode & 0o077) !== 0 ||
          (typeof process.getuid === "function" &&
            info.uid !== process.getuid())))
    )
      failure();
  }
  async #prepareDirectory() {
    await this.#fs.mkdir(this.#directory, { recursive: true, mode: 0o700 });
    this.#checkMetadata(await this.#fs.lstat(this.#directory), true);
  }
  async #read(name, max) {
    const path = join(this.#directory, name);
    let handle;
    let existed = false;
    try {
      const before = await this.#fs.lstat(path);
      existed = true;
      this.#checkMetadata(before);
      handle = await this.#fs.open(
        path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      const info = await handle.stat();
      this.#checkMetadata(info);
      if (info.size < 1 || info.size > max) failure();
      const bytes = Buffer.alloc(max + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await handle.read(
          bytes,
          offset,
          bytes.length - offset,
          offset,
        );
        if (result.bytesRead === 0) break;
        offset += result.bytesRead;
      }
      if (offset !== info.size || offset > max) failure();
      return bytes.subarray(0, offset);
    } catch (error) {
      if (error?.code === "ENOENT" && !existed) return null;
      if (error instanceof DirectStorageError) throw error;
      failure("DIRECT_STORAGE_READ_FAILED");
    } finally {
      await handle?.close();
    }
  }
  async #publish(name, bytes, replace = false) {
    const temp = join(
      this.#directory,
      `.tmp-${randomBytes(16).toString("hex")}`,
    );
    let handle;
    try {
      handle = await this.#fs.open(temp, "wx", 0o600);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = undefined;
      if (replace) await this.#fs.rename(temp, join(this.#directory, name));
      else {
        try {
          await this.#fs.link(temp, join(this.#directory, name));
        } catch (error) {
          if (error?.code === "EEXIST") return false;
          throw error;
        }
      }
      if (process.platform !== "win32") {
        const directory = await this.#fs.open(
          this.#directory,
          constants.O_RDONLY | (constants.O_DIRECTORY ?? 0),
        );
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
      return true;
    } catch {
      failure("DIRECT_STORAGE_WRITE_FAILED");
    } finally {
      let failed = false;
      try {
        await handle?.close();
      } catch {
        failed = true;
      }
      try {
        await this.#fs.rm(temp, { force: true });
      } catch {
        failed = true;
      }
      if (failed) failure("DIRECT_STORAGE_WRITE_FAILED");
    }
  }
  async #encrypt(state) {
    const plain = payloadFor(state);
    const key = randomBytes(32);
    const nonce = randomBytes(12);
    try {
      const keyText = KEY_PURPOSE + key.toString("base64url");
      const wrapped = await this.#crypto(() =>
        this.#storage.encryptStringAsync(keyText),
      );
      if (
        !Buffer.isBuffer(wrapped) ||
        wrapped.length < 16 ||
        wrapped.length > 8192 ||
        wrapped.includes(Buffer.from(keyText))
      )
        failure("DIRECT_STORAGE_UNAVAILABLE");
      const roundTrip = await this.#crypto(() =>
        this.#storage.decryptStringAsync(wrapped),
      );
      record(roundTrip, ["result", "shouldReEncrypt"]);
      if (
        roundTrip.result !== keyText ||
        typeof roundTrip.shouldReEncrypt !== "boolean"
      )
        failure("DIRECT_STORAGE_UNAVAILABLE");
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(AAD);
      const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
      const bytes = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          purpose: PURPOSE,
          wrappedKey: wrapped.toString("base64url"),
          nonce: nonce.toString("base64url"),
          tag: cipher.getAuthTag().toString("base64url"),
          ciphertext: ciphertext.toString("base64url"),
        }) + "\n",
      );
      if (
        plain.length > MAX_PLAINTEXT_BYTES ||
        bytes.length > MAX_DIRECT_STORE_BYTES
      )
        failure();
      return bytes;
    } catch (error) {
      if (error instanceof DirectStorageError) throw error;
      failure("DIRECT_STORAGE_UNAVAILABLE");
    } finally {
      key.fill(0);
      plain.fill(0);
    }
  }
  async #decrypt(bytes) {
    let key, plain, partial;
    try {
      const text = bytes.toString("utf8");
      const value = JSON.parse(text);
      record(value, [
        "schemaVersion",
        "purpose",
        "wrappedKey",
        "nonce",
        "tag",
        "ciphertext",
      ]);
      if (
        value.schemaVersion !== 1 ||
        value.purpose !== PURPOSE ||
        JSON.stringify(value) + "\n" !== text
      )
        failure();
      const wrapped = decode(value.wrappedKey);
      if (wrapped.length < 16 || wrapped.length > 8192) failure();
      const nonce = decode(value.nonce, 12);
      const tag = decode(value.tag, 16);
      const ciphertext = decode(value.ciphertext);
      if (ciphertext.length > MAX_PLAINTEXT_BYTES) failure();
      let opened;
      try {
        opened = await this.#crypto(() =>
          this.#storage.decryptStringAsync(wrapped),
        );
      } catch {
        failure("DIRECT_STORAGE_KEY_UNAVAILABLE");
      }
      record(opened, ["result", "shouldReEncrypt"]);
      if (
        typeof opened.result !== "string" ||
        opened.result.length !== KEY_PURPOSE.length + 43 ||
        typeof opened.shouldReEncrypt !== "boolean" ||
        !opened.result.startsWith(KEY_PURPOSE)
      )
        failure();
      key = decode(opened.result.slice(KEY_PURPOSE.length), 32);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      partial = decipher.update(ciphertext);
      plain = Buffer.concat([partial, decipher.final()]);
      return { state: stateFrom(plain), rotate: opened.shouldReEncrypt };
    } catch (error) {
      if (error instanceof DirectStorageError) throw error;
      failure();
    } finally {
      key?.fill(0);
      plain?.fill(0);
      partial?.fill(0);
    }
  }
  async #marker(state) {
    const expected = state.identity.summary().hostFingerprint + "\n";
    let marker = await this.#read("identity.anchor", 44);
    if (marker === null) {
      await this.#publish("identity.anchor", Buffer.from(expected));
      marker = await this.#read("identity.anchor", 44);
    }
    if (!marker?.equals(Buffer.from(expected, "ascii"))) failure();
  }
  async #load() {
    let bytes = await this.#read("state.bin", MAX_DIRECT_STORE_BYTES);
    if (bytes === null) {
      if ((await this.#read("identity.anchor", 44)) !== null)
        failure("DIRECT_STORAGE_IDENTITY_MISSING");
      const initial = {
        identity: createDirectHostIdentity(),
        hosts: new Map(),
      };
      await this.#publish("state.bin", await this.#encrypt(initial));
      bytes = await this.#read("state.bin", MAX_DIRECT_STORE_BYTES);
      if (bytes === null) failure("DIRECT_STORAGE_READ_FAILED");
    }
    const loaded = await this.#decrypt(bytes);
    await this.#marker(loaded.state);
    if (loaded.rotate) await this.#save(loaded.state);
    return loaded.state;
  }
  async #save(state) {
    await this.#publish("state.bin", await this.#encrypt(state), true);
  }
  loadOrCreateHostIdentity() {
    return this.#run(async () => (await this.#load()).identity);
  }
  listTrustedHosts() {
    return this.#run(async () =>
      Object.freeze(
        [...(await this.#load()).hosts].map(([id, fingerprint]) =>
          Object.freeze({ peerId: id, hostFingerprint: fingerprint }),
        ),
      ),
    );
  }
  confirmHost(id, invitation, settings = {}) {
    return this.#run(async () => {
      peerId(id);
      record(
        settings,
        Object.hasOwn(settings ?? {}, "now") ? ["now"] : [],
        "DIRECT_STORAGE_INVALID_INPUT",
      );
      if (!isVerifiedDirectInvitation(invitation))
        failure("DIRECT_STORAGE_INVALID_INPUT");
      invitation.assertActive(settings);
      const state = await this.#load();
      invitation.assertActive(settings);
      const fingerprint = invitation.summary().hostFingerprint;
      const previous = state.hosts.get(id);
      if (previous && previous !== fingerprint)
        throw new DirectInvitationError("DIRECT_HOST_KEY_MISMATCH");
      if (!previous) {
        if (state.hosts.size >= MAX_DIRECT_TRUSTED_HOSTS)
          failure("DIRECT_STORAGE_FULL");
        state.hosts.set(id, fingerprint);
        await this.#save(state);
      }
      return Object.freeze({ peerId: id, hostFingerprint: fingerprint });
    });
  }
  parseInvitationForPeer(id, url, settings = {}) {
    return this.#run(async () => {
      peerId(id);
      record(
        settings,
        Object.hasOwn(settings ?? {}, "now") ? ["now"] : [],
        "DIRECT_STORAGE_INVALID_INPUT",
      );
      const expected = (await this.#load()).hosts.get(id);
      if (!expected) failure("DIRECT_STORAGE_TRUST_REQUIRED");
      return parseDirectInvitation(url, {
        ...settings,
        expectedHostFingerprint: expected,
      });
    });
  }
  forgetHost(id) {
    return this.#run(async () => {
      peerId(id);
      const state = await this.#load();
      if (state.hosts.delete(id)) await this.#save(state);
    });
  }
}

export function createDirectSecurityStore(options = {}, dependencies = {}) {
  try {
    record(options, [
      "userDataPath",
      "safeStorageImpl",
      ...(Object.hasOwn(options ?? {}, "platform") ? ["platform"] : []),
    ]);
    const {
      userDataPath,
      safeStorageImpl,
      platform = process.platform,
    } = options;
    record(
      dependencies,
      ["fsImpl", "cryptoTimeoutMs"].filter((key) =>
        Object.hasOwn(dependencies ?? {}, key),
      ),
    );
    const cryptoTimeoutMs =
      dependencies.cryptoTimeoutMs === undefined
        ? DIRECT_STORAGE_CRYPTO_TIMEOUT_MS
        : dependencies.cryptoTimeoutMs;
    if (
      !Number.isSafeInteger(cryptoTimeoutMs) ||
      cryptoTimeoutMs < 1 ||
      cryptoTimeoutMs > DIRECT_STORAGE_CRYPTO_TIMEOUT_MS
    )
      failure("DIRECT_STORAGE_INVALID_INPUT");
    if (
      typeof userDataPath !== "string" ||
      userDataPath.length > 4096 ||
      userDataPath.includes("\0") ||
      !isAbsolute(userDataPath) ||
      typeof platform !== "string"
    )
      failure("DIRECT_STORAGE_INVALID_INPUT");
    return new DirectSecurityStore(
      join(resolve(userDataPath), "direct-security"),
      safeStorageImpl,
      platform,
      dependencies.fsImpl ?? fs,
      cryptoTimeoutMs,
    );
  } catch {
    failure("DIRECT_STORAGE_INVALID_INPUT");
  }
}
