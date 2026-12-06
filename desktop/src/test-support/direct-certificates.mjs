import { execFile } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Test-only, short-lived keys. Never checked into git or used by the application.
export async function createTestCertificate({
  dnsName = "spectemus-direct.invalid",
  startDate = "-1d",
  validityDays = 3,
  extensions = [`SAN=DNS:${dnsName}`, "EKU=serverAuth"],
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), "spectemus-test-tls-"));
  const path = join(directory, "peer.p12");
  const passphrase = randomBytes(32).toString("base64url");
  const keytool = process.env.JAVA_HOME
    ? join(
        process.env.JAVA_HOME,
        "bin",
        process.platform === "win32" ? "keytool.exe" : "keytool",
      )
    : "keytool";
  const common = [
    "-keystore",
    path,
    "-storetype",
    "PKCS12",
    "-storepass:env",
    "SPECTEMUS_TEST_PFX_PASSWORD",
    "-alias",
    "peer",
  ];
  const options = {
    env: { ...process.env, SPECTEMUS_TEST_PFX_PASSWORD: passphrase },
    timeout: 20_000,
    windowsHide: true,
  };
  try {
    await execute(
      keytool,
      [
        "-genkeypair",
        ...common,
        "-keyalg",
        "EC",
        "-groupname",
        "secp256r1",
        "-sigalg",
        "SHA256withECDSA",
        "-dname",
        `CN=${dnsName}`,
        ...extensions.flatMap((extension) => ["-ext", extension]),
        "-startdate",
        startDate,
        "-validity",
        String(validityDays),
        "-noprompt",
      ],
      options,
    );
    const { stdout } = await execute(
      keytool,
      ["-exportcert", ...common, "-rfc"],
      options,
    );
    return {
      certificate: new X509Certificate(stdout),
      pfx: await readFile(path),
      passphrase,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
