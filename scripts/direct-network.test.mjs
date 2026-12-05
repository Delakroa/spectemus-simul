import assert from "node:assert/strict";
import { once } from "node:events";
import { createSocket } from "node:dgram";
import test from "node:test";
import {
  isGlobalAddress,
  canonicalAddress,
  collectAddresses,
  parseNatPmpAddress,
  queryNatPmpAddress,
  readDefaultGateway,
  buildNetworkReport,
} from "./direct-network.mjs";
import { runDoctor } from "./direct-doctor.mjs";

test("only conservative global candidates, never private/CGNAT/docs/multicast", () => {
  for (const address of [
    "10.0.0.1",
    "127.0.0.1",
    "100.64.0.1",
    "100.127.255.255",
    "169.254.1.1",
    "172.16.0.1",
    "192.168.1.1",
    "192.0.2.1",
    "198.18.0.1",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::ffff:8.8.8.8",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "2001:db8::1",
    "2002:808:808::1",
    "3fff::1",
    "2606:4700:4700::1111%en0",
    "2606:4700:4700::1111%25en0",
    "invalid",
    null,
    123,
  ])
    assert.equal(isGlobalAddress(address), false, address);
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])
    assert.equal(isGlobalAddress(address), true, address);
  assert.equal(
    canonicalAddress("2606:4700:4700:0:0:0:0:1111"),
    "2606:4700:4700::1111",
  );
});
test("local inventory excludes loopback and report redacts addresses by default", () => {
  const rows = collectAddresses({
    test: [
      { address: "127.0.0.1", internal: true },
      { address: "192.168.1.3", internal: false },
      { address: "2606:4700:4700::1111", internal: false },
    ],
  });
  const report = buildNetworkReport(rows, {
    status: "ROUTER_REPORTS_GLOBAL_IPV4",
    address: "8.8.8.8",
  });
  assert.equal(rows.length, 2);
  assert.equal(report.reachability, "NOT_EXTERNALLY_VERIFIED");
  assert.equal(report.browserTrust, "NOT_ASSESSED");
  assert.doesNotMatch(JSON.stringify(report), /192\.168|2606:|8\.8\.8\.8/);
  assert.equal(buildNetworkReport(rows, undefined, true).addresses.length, 2);
});
test("router address is not proof of port mapping, and timeout is not proof of CGNAT", () => {
  assert.equal(
    buildNetworkReport([], { status: "ROUTER_REPORTS_GLOBAL_IPV4" }).routeState,
    "ROUTER_MAPPING_REQUIRED_OR_UNVERIFIED",
  );
  assert.equal(
    buildNetworkReport([], { status: "ROUTER_NO_RESPONSE" }).routeState,
    "NO_GLOBAL_ADDRESS_CONFIRMED",
  );
});
test("read-only route parsing supports Mac/Linux/Windows, rejects public or missing gateways", async () => {
  for (const [platform, stdout] of [
    ["darwin", "gateway: 192.168.1.1\n"],
    ["linux", "default via 192.168.1.1 dev test\n"],
    ["win32", "192.168.1.1\r\n"],
  ]) {
    assert.equal(
      await readDefaultGateway(platform, async (_command, args) => {
        assert.doesNotMatch(args.join(" "), /New-Net|Add-|delete|MAP/);
        return { stdout };
      }),
      "192.168.1.1",
    );
  }
  assert.equal(
    await readDefaultGateway("darwin", async () => ({
      stdout: "gateway: 8.8.8.8",
    })),
    null,
  );
  assert.equal(await readDefaultGateway("unknown"), null);
});
test("NAT-PMP parser checks exact response length, version, opcode and result", () => {
  const packet = Buffer.from([0, 128, 0, 0, 0, 0, 0, 1, 8, 8, 8, 8]);
  assert.deepEqual(parseNatPmpAddress(packet), {
    status: "ROUTER_REPORTS_GLOBAL_IPV4",
    address: "8.8.8.8",
  });
  for (const invalid of [
    packet.subarray(0, 11),
    Buffer.concat([packet, Buffer.from([0])]),
    Buffer.from([1, ...packet.subarray(1)]),
    Buffer.from([0, 129, ...packet.subarray(2)]),
  ])
    assert.equal(parseNatPmpAddress(invalid), null);
  const denied = Buffer.from(packet);
  denied.writeUInt16BE(2, 2);
  assert.equal(parseNatPmpAddress(denied).status, "ROUTER_REFUSED");
});
test("NAT-PMP sends only GetExternalAddress, never changes mappings", async (t) => {
  const router = createSocket("udp4");
  router.bind(0, "127.0.0.1");
  await once(router, "listening");
  t.after(() => router.close());
  let observed;
  router.on("message", (data, peer) => {
    observed = [...data];
    router.send(
      Buffer.from([0, 128, 0, 0, 0, 0, 0, 1, 100, 64, 0, 1]),
      peer.port,
      peer.address,
    );
  });
  const result = await queryNatPmpAddress({
    gateway: "127.0.0.1",
    port: router.address().port,
  });
  assert.deepEqual(observed, [0, 0]);
  assert.equal(result.status, "ROUTER_REPORTS_NON_GLOBAL_IPV4");
  await assert.rejects(
    queryNatPmpAddress({ gateway: "8.8.8.8" }),
    /local gateway/,
  );
});
test("doctor does not query any router unless opted in", async () => {
  let called = false;
  const deps = {
    collect: () => [],
    gateway: async () => {
      called = true;
      return "192.168.1.1";
    },
    query: async () => ({ status: "ROUTER_NO_RESPONSE" }),
  };
  assert.equal((await runDoctor([], deps)).router.status, "NOT_QUERIED");
  assert.equal(called, false);
  assert.equal(
    (await runDoctor(["--", "--router-info"], deps)).router.status,
    "ROUTER_NO_RESPONSE",
  );
  assert.equal(called, true);
  await assert.rejects(runDoctor(["--map-port"], deps), /Использование/);
});
