import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import {
  startReachabilityProbe,
  parseProbeOptions,
} from "./direct-reachability.mjs";

async function localGet(
  probe,
  { path = new URL(probe.url).pathname, headers = {}, method = "GET" } = {},
) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: probe.port,
        path,
        method,
        headers: { Host: new URL(probe.url).host, ...headers },
      },
      (response) => {
        let body = "";
        response.on("data", (data) => (body += data));
        response.on("end", () =>
          resolve({ status: response.statusCode, body }),
        );
      },
    );
    req.once("error", reject);
    req.end();
  });
}
test("CLI requires explicit listen and an existing non-loopback interface", () => {
  const rows = [{ address: "192.168.1.2" }];
  assert.throws(
    () => parseProbeOptions(["--bind", "192.168.1.2"], rows),
    /--listen/,
  );
  assert.throws(
    () =>
      parseProbeOptions(
        ["--listen", "--bind", "0.0.0.0", "--public-address", "8.8.8.8"],
        rows,
      ),
    /--bind/,
  );
  assert.throws(
    () => parseProbeOptions(["--listen", "--bind", "192.168.1.2"], rows),
    /глобальный/,
  );
  assert.equal(
    parseProbeOptions(
      ["--listen", "--bind", "192.168.1.2", "--public-address", "8.8.8.8"],
      rows,
    ).advertisedAddress,
    "8.8.8.8",
  );
});
test("scoped public IPv6 and invalid timeout are rejected before listening", async () => {
  for (const timeoutMs of [
    0,
    -1,
    120_001,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    await assert.rejects(
      startReachabilityProbe({
        bindAddress: "127.0.0.1",
        advertisedAddress: "8.8.8.8",
        timeoutMs,
      }),
      /timeout/,
    );
  }
  await assert.rejects(
    startReachabilityProbe({
      bindAddress: "127.0.0.1",
      advertisedAddress: "2606:4700:4700::1111%en0",
    }),
    /Некорректный/,
  );
});
test("loopback with spoofed XFF cannot satisfy the external gate", async (t) => {
  const probe = await startReachabilityProbe({
    bindAddress: "127.0.0.1",
    advertisedAddress: "8.8.8.8",
    timeoutMs: 150,
  });
  t.after(() => probe.stop());
  assert.equal(
    (await localGet(probe, { headers: { "X-Forwarded-For": "1.1.1.1" } }))
      .status,
    403,
  );
  const result = await probe.result;
  assert.equal(result.status, "NO_EXTERNAL_REQUEST_OBSERVED");
  assert.equal(result.tlsVerified, false);
});
test("wrong path, Host and method fail without accepting payloads", async (t) => {
  const probe = await startReachabilityProbe({
    bindAddress: "127.0.0.1",
    advertisedAddress: "8.8.8.8",
  });
  t.after(() => probe.stop());
  assert.equal((await localGet(probe, { path: "/" })).status, 404);
  assert.equal(
    (await localGet(probe, { headers: { Host: "wrong.invalid" } })).status,
    404,
  );
  assert.equal((await localGet(probe, { method: "POST" })).status, 404);
  assert.equal(
    (await localGet(probe, { headers: { "Content-Length": "1" } })).status,
    404,
  );
  probe.stop();
  assert.equal((await probe.result).status, "STOPPED");
});
test("simulated external peer is single-use and never claims TLS, identity or distinct networks", async (t) => {
  // Handler test only. Injecting peer classification is NOT external evidence.
  const probe = await startReachabilityProbe({
    bindAddress: "127.0.0.1",
    advertisedAddress: "8.8.8.8",
    externalPeer: () => true,
  });
  t.after(() => probe.stop());
  assert.equal((await localGet(probe)).status, 200);
  assert.deepEqual(await probe.result, {
    status: "EXTERNAL_REQUEST_OBSERVED",
    tlsVerified: false,
    guestIdentityVerified: false,
    distinctNetworkVerified: false,
  });
  await assert.rejects(localGet(probe));
});
test("port 80 URL/Host is canonical, not a mismatching explicit default port", async (t) => {
  const probe = await startReachabilityProbe({
    bindAddress: "127.0.0.1",
    advertisedAddress: "8.8.8.8",
    publicPort: 80,
    externalPeer: () => true,
  });
  t.after(() => probe.stop());
  assert.equal(new URL(probe.url).host, "8.8.8.8");
  assert.equal((await localGet(probe)).status, 200);
});
test("another address of the host itself is not external evidence", async (t) => {
  const probe = await startReachabilityProbe({
    bindAddress: "127.0.0.1",
    advertisedAddress: "8.8.8.8",
    ownAddresses: ["127.0.0.1"],
    externalPeer: () => true,
  });
  t.after(() => probe.stop());
  assert.equal((await localGet(probe)).status, 403);
  probe.stop();
  assert.equal((await probe.result).status, "STOPPED");
});
