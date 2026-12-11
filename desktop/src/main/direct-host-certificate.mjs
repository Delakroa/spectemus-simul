import { execFile } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DIRECT_TLS_SERVER_NAME } from "./direct-invite.mjs";

const execute = promisify(execFile);
const PASSWORD_ENV = "SPECTEMUS_DIRECT_PFX_PASSWORD";

export function resolveDirectKeytool({
  packaged,
  resourcesPath,
  javaHome = process.env.JAVA_HOME,
  platform = process.platform,
}) {
  const executable = platform === "win32" ? "keytool.exe" : "keytool";
  if (packaged)
    return join(resourcesPath, "sidecars", "runtime", "bin", executable);
  return javaHome ? join(javaHome, "bin", executable) : executable;
}

// Fixed local tool/arguments, no shell, networking or OS trust modification.
export async function createDirectHostCertificate(
  keytool,
  signal,
  directory = tmpdir(),
) {
  signal?.throwIfAborted();
  const root = await mkdtemp(join(directory, "spectemus-direct-tls-"));
  const path = join(root, "room.p12");
  const passphrase = randomBytes(32).toString("base64url");
  const args = [
    "-keystore",
    path,
    "-storetype",
    "PKCS12",
    "-storepass:env",
    PASSWORD_ENV,
    "-alias",
    "room",
  ];
  const env = { ...process.env, [PASSWORD_ENV]: passphrase };
  for (const key of [
    "JDK_JAVA_OPTIONS",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "CLASSPATH",
  ])
    delete env[key];
  const options = {
    env,
    signal,
    timeout: 12_000,
    maxBuffer: 16_384,
    windowsHide: true,
  };
  let result;
  try {
    await execute(
      keytool,
      [
        "-genkeypair",
        ...args,
        "-keyalg",
        "EC",
        "-groupname",
        "secp256r1",
        "-sigalg",
        "SHA256withECDSA",
        "-dname",
        `CN=${DIRECT_TLS_SERVER_NAME}`,
        "-ext",
        `SAN=DNS:${DIRECT_TLS_SERVER_NAME}`,
        "-ext",
        "EKU=serverAuth",
        "-startdate",
        "-1H",
        "-validity",
        "1",
        "-noprompt",
      ],
      options,
    );
    const { stdout } = await execute(
      keytool,
      ["-exportcert", ...args, "-rfc"],
      options,
    );
    result = {
      certificate: new X509Certificate(stdout),
      pfx: await readFile(path, { signal }),
      passphrase,
    };
  } catch {
    throw new Error("DIRECT_HOST_CERTIFICATE_FAILED");
  } finally {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      result?.pfx.fill(0);
      throw new Error("DIRECT_HOST_CERTIFICATE_FAILED");
    }
  }
  return result;
}
