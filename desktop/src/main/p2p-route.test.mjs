import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import { darwinPath, windowsPath } from "./p2p-system-path.mjs";
import { createRouteObserver, createRoutedProbeAccess } from "./p2p-route.mjs";

const network = {
  STUN: "stun:address.example.invalid:3478",
  SIGNAL: ["wss://first.example.invalid", "wss://second.example.invalid"],
};
const V4 = "1.1.1.1",
  V6 = "2606:4700:4700::1111";
const server = "1.0.0.1",
  server6 = "2606:4700:4700::1001";
const addr = (address, internal = false) => ({ address, internal });
const addresses = [
  addr("10.7.0.2"),
  addr("fd00::7"),
  addr("fe80::8"),
  addr("127.0.0.1", true),
];
function setup(overrides = {}) {
  const calls = { dns: [], proxy: [], paths: [] };
  const routes = new Map(
    [V4, V6, server, server6].map((ip) => [
      ip,
      { name: "utun7", gateway: "gateway" },
    ]),
  );
  const options = {
    platform: "darwin",
    network,
    path: async (ip) => {
      calls.paths.push(ip);
      return routes.get(ip);
    },
    interfaces: () => ({
      utun7: addresses,
      en0: [addr("192.168.10.8"), addr("fd00::9")],
    }),
    session: {
      resolveProxy: async (url) => {
        calls.proxy.push(url);
        return "DIRECT";
      },
      resolveHost: async (host) => {
        calls.dns.push(host);
        return {
          endpoints: [
            { family: "ipv4", address: server },
            { family: "ipv6", address: server6 },
          ],
        };
      },
    },
    ...overrides,
  };
  return { ...createRouteObserver(options), calls, options, routes };
}
test("macOS retries cannot use a different interface before proxy or DNS", async () => {
  const x = setup({ authorizePath: () => false });
  assert.equal(await x.observeRoute(), null);
  assert.deepEqual(x.calls.proxy, []);
  assert.deepEqual(x.calls.dns, []);
});
test("the selected peer must follow the approved route, not only the discovery servers", async () => {
  const a = setup(),
    ip = "8.8.8.8";
  assert(await a.observeRoute());
  a.routes.set(ip, { ...a.routes.get(V4) });
  assert(await a.observeRoute(ip));
  a.routes.set(ip, { name: "other" });
  assert.equal(await a.observeRoute(ip), null);
  assert.equal(await a.observeRoute(), null);
  assert.equal(await setup().observeRoute("untrusted.invalid"), null);
});
test("macOS queries one numeric destination without shell, checks flags and distinguishes absent IPv6", async () => {
  const text =
    "  gateway: link#9\n  interface: utun7\n  flags: <UP,DONE,GLOBAL>\n";
  const path = await darwinPath(V6, undefined, async (exe, args, opts) => {
    assert.equal(exe, "/sbin/route");
    assert.deepEqual(args, ["-n", "get", "-inet6", V6]);
    assert(!opts.shell && opts.timeout > 0);
    return { stdout: text };
  });
  assert.deepEqual(path, { name: "utun7", gateway: "link#9" });
  for (const stdout of [
    "",
    text.replace("UP", "REJECT"),
    text.replace("UP", "UP,BLACKHOLE"),
  ])
    await assert.rejects(
      darwinPath(V4, undefined, async () => ({ stdout })),
      /NO_ROUTE/,
    );
  const missing = async () => {
    throw { stderr: "route: writing to routing socket: not in table" };
  };
  assert.equal(await darwinPath(V6, undefined, missing), null);
  await assert.rejects(darwinPath(V4, undefined, missing));
  await assert.rejects(
    darwinPath(V6, undefined, async () => {
      throw { stderr: "permission denied" };
    }),
  );
  await assert.rejects(
    darwinPath("-n", undefined, async () => assert.fail()),
    /BAD_ADDRESS/,
  );
});

test("Windows: selects unique OS source, no bind or data, closes on errors and duplicate IP", async () => {
  const name = "Беспроводная сеть";
  const socket = new EventEmitter();
  let closed = 0,
    tries = 0;
  socket.connect = (port, dst, done) => {
    tries++;
    assert.equal(port, 3478);
    assert.equal(dst, V4);
    done();
  };
  socket.address = () => ({ address: "10.7.0.2" });
  socket.close = () => closed++;
  const factory = (family) => {
    assert.equal(family, "udp4");
    return socket;
  };
  const read = (ips) => windowsPath(V4, undefined, factory, () => ips);
  assert.deepEqual(await read({ [name]: addresses }), {
    name,
    source: "10.7.0.2",
  });
  await assert.rejects(read({ [name]: addresses, Ethernet: addresses }));
  await assert.rejects(read({ [name]: [addr("10.7.0.2", true)] }));
  await assert.rejects(windowsPath("bad", undefined, factory), /BAD_ADDRESS/);
  assert.equal(tries, 3);
  assert.equal(closed, 3);
});
test("Windows: connect callback preserves an absent IPv6 route but rejects access errors and missing IPv4", async () => {
  for (const [ip, code] of [
    [V6, "ENETUNREACH"],
    [V6, "EACCES"],
    [V4, "ENETUNREACH"],
  ]) {
    const udp = new EventEmitter();
    let closed = 0;
    udp.connect = (_port, _ip, callback) =>
      callback(Object.assign(new Error(), { code }));
    udp.address = () => ({ address: ip === V6 ? "fd00::7" : "10.7.0.2" });
    udp.close = () => closed++;
    const result = windowsPath(
      ip,
      undefined,
      () => udp,
      () => ({ Ethernet: addresses }),
    );
    if (ip === V6 && code === "ENETUNREACH") assert.equal(await result, null);
    else await assert.rejects(result, /NO_ROUTE/);
    assert.equal(closed, 1);
  }
});

test("Windows: only a missing IPv6 route can be skipped, failed or cancelled sockets close", async () => {
  for (const code of ["ENETUNREACH", "EACCES", "abort"]) {
    const controller = new AbortController();
    const udp = new EventEmitter();
    let closed = 0;
    udp.close = () => closed++;
    udp.connect = () =>
      code === "abort" ? controller.abort() : udp.emit("error", { code });
    const result = windowsPath(V6, controller.signal, () => udp);
    if (code === "ENETUNREACH") assert.equal(await result, null);
    else await assert.rejects(result, /NO_ROUTE/);
    assert.equal(closed, 1);
  }
});
test("selected adapter only, bounded observation, DNS reused, proxy checked each time", async () => {
  const x = setup({ requireVpn: true });
  const first = await x.observeRoute();
  assert(first.verified && first.vpn);
  assert.deepEqual(first.addresses, ["10.7.0.2", "fd00::7"]);
  assert(!JSON.stringify(first).includes("utun7"));
  assert.deepEqual(await x.observeRoute(), first);
  assert.equal(x.calls.dns.length, 3);
  assert.deepEqual(x.calls.proxy.slice(0, 3), [
    "https://address.example.invalid/",
    "wss://first.example.invalid/",
    "wss://second.example.invalid/",
  ]);
  assert.equal(x.calls.proxy.length, 6);
  assert.equal(x.calls.paths.filter((ip) => ip === server).length, 2);
});
test("IPv4-only requires an explicit IPv6 absence and reachable endpoints", async () => {
  const x = setup();
  x.routes.set(V6, null);
  x.routes.set(server6, null);
  assert.deepEqual((await x.observeRoute()).addresses, ["10.7.0.2"]);
  x.routes.set(server6, { name: "en0" });
  assert.equal(await x.observeRoute(), null);
  const y = setup();
  y.routes.set(V6, null);
  y.routes.set(server6, null);
  y.options.session.resolveHost = async () => ({
    endpoints: [{ family: "ipv6", address: server6 }],
  });
  assert.equal(await y.observeRoute(), null);
});
test("dual-stack split, hidden failure, separate STUN path and proxy fallback are refused", async () => {
  for (const [target, bad] of [
    [V4, null],
    [V6, undefined],
    [V6, { name: "en0" }],
    [server, { name: "en0" }],
    [server6, { name: "en0" }],
  ]) {
    const x = setup();
    x.routes.set(target, bad);
    assert.equal(await x.observeRoute(), null);
  }
  for (const url of [
    "https://address.example.invalid/",
    "wss://second.example.invalid/",
  ]) {
    const x = setup();
    x.options.session.resolveProxy = async (item) =>
      item === url ? "PROXY local:80; DIRECT" : "DIRECT";
    assert.equal(await x.observeRoute(), null);
    assert.equal(x.calls.dns.length, 0);
  }
});
test("under Windows an adapter name cannot assert tunnel status or silently change", async () => {
  const x = setup({ platform: "win32" });
  assert.equal((await x.observeRoute()).vpn, false);
  for (const ip of x.routes.keys()) x.routes.set(ip, { name: "en0" });
  assert.equal(await x.observeRoute(), null);
  const y = setup({ platform: "win32", requireVpn: true });
  assert.equal(await y.observeRoute(), null);
  assert.equal(y.calls.dns.length, 0);
});

test("blocked configuration and invalid or non-public DNS never reach a target", async () => {
  for (const values of [
    { STUN: "turn:host.example:3478" },
    { SIGNAL: ["ws://first.example.invalid"] },
    { SIGNAL: ["wss://untrusted.invalid/path"] },
  ])
    assert.throws(() => setup({ network: { ...network, ...values } }));
  for (const endpoints of [
    [],
    [{ family: "ipv4", address: "127.0.0.1" }],
    [{ family: "ipv6", address: server }],
    Array(13).fill({ family: "ipv4", address: server }),
  ]) {
    const x = setup();
    x.options.session.resolveHost = async () => ({ endpoints });
    assert.equal(await x.observeRoute(), null);
    assert.deepEqual(x.calls.paths, [V4, V6]);
  }
});
test("change during DNS and lost VPN after a good check revoke this observer permanently", async () => {
  const x = setup();
  x.options.session.resolveHost = async () => {
    x.routes.set(V4, { name: "utun7", gateway: "other" });
    return { endpoints: [{ family: "ipv4", address: server }] };
  };
  assert.equal(await x.observeRoute(), null);
  const y = setup();
  assert((await y.observeRoute()).verified);
  const original = new Map(y.routes);
  for (const ip of y.routes.keys()) y.routes.set(ip, { name: "en0" });
  assert.equal(await y.observeRoute(), null);
  for (const [ip, item] of original) y.routes.set(ip, item);
  assert.equal(await y.observeRoute(), null);
});
test("concurrent checks share one snapshot; close cancels a late dependency", async () => {
  const x = setup();
  let resolve;
  const delayed = new Promise((r) => (resolve = r));
  x.options.session.resolveProxy = () => delayed;
  const one = x.observeRoute(),
    two = x.observeRoute();
  assert.equal(one, two);
  await tick();
  x.close();
  assert.equal(await one, null);
  resolve("DIRECT");
  await tick();
  assert.equal(x.calls.dns.length, 0);
  assert.equal(await x.observeRoute(), null);
});
test("a hung proxy resolver cannot block indefinitely", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const x = setup();
  x.options.session.resolveProxy = () => new Promise(() => {});
  const pending = x.observeRoute();
  await tick();
  t.mock.timers.tick(5000);
  assert.equal(await pending, null);
  assert.equal(await x.observeRoute(), null);
});
test("same adapter and address set but a changed target gateway or selected source still stops", async () => {
  const x = setup();
  assert((await x.observeRoute()).verified);
  x.routes.set(server, { name: "utun7", gateway: "alternate" });
  assert.equal(await x.observeRoute(), null);
  const y = setup({
    platform: "win32",
    interfaces: () => ({ utun7: [...addresses, addr("10.7.0.3")] }),
  });
  y.routes.set(server, { name: "utun7", source: "10.7.0.2" });
  assert((await y.observeRoute()).verified);
  y.routes.set(server, { name: "utun7", source: "10.7.0.3" });
  assert.equal(await y.observeRoute(), null);
});
test("main owns consent; a disabled check performs no network lookup", () => {
  let lookups = 0;
  const session = { resolveProxy: () => lookups++ };
  const access = createRoutedProbeAccess(
    ({ consent }) => (consent ? {} : null),
    { network, session, consent: false },
  );
  assert.equal(access, null);
  assert.equal(lookups, 0);
});

test("after DIRECT only the pinned base and peer matter; losing a discovery route alone is harmless", async () => {
  const x = setup(),
    peer = "8.8.8.8";
  x.routes.set(peer, { ...x.routes.get(V4) });
  assert.equal(x.peerOnly(), false);
  const first = await x.observeRoute();
  assert.equal(x.peerOnly(), false);
  assert(await x.observeRoute(peer));
  assert.equal(x.peerOnly(), true);
  const before = x.calls.proxy.length;
  x.calls.paths.length = 0;
  x.routes.delete(server);
  x.options.session.resolveProxy = async () =>
    assert.fail("no signalling after DIRECT");
  assert.deepEqual(await x.observeRoute(peer), first);
  assert.equal(x.calls.proxy.length, before);
  assert.deepEqual(x.calls.paths, [V4, V6, peer, V4, V6]);
  x.routes.set(peer, { name: "utun7", gateway: "alternate" });
  assert.equal(await x.observeRoute(peer), null);
  assert.equal(await x.observeRoute(), null);
  assert(!x.peerOnly());
});
test("peer-only still rejects a changed peer, lost base route or lost tunnel", async () => {
  for (const fault of ["base", "tunnel", "other-peer"]) {
    const x = setup(),
      peer = "8.8.8.8";
    x.routes.set(peer, { ...x.routes.get(V4) });
    assert(await x.observeRoute(peer));
    assert(x.peerOnly());
    if (fault === "base")
      x.routes.set(V4, { name: "utun7", gateway: "changed" });
    if (fault === "tunnel")
      for (const ip of x.routes.keys()) x.routes.set(ip, { name: "en0" });
    assert.equal(
      await x.observeRoute(fault === "other-peer" ? "8.8.4.4" : peer),
      null,
    );
  }
});
test("Windows recovery cannot start external lookups on a different adapter or address", async () => {
  let expected;
  const authorizePath = (signature) => {
    expected ??= signature;
    return signature === expected;
  };
  const again = (name, ip) =>
    setup({
      platform: "win32",
      authorizePath,
      interfaces: () => ({ [name]: [addr(ip), addr("fd00::7")] }),
      path: async () => ({ name, source: ip }),
    });
  assert(await again("Tunnel", "10.7.0.2").observeRoute());
  assert(await again("Tunnel", "10.7.0.2").observeRoute());
  for (const other of [
    again("Ethernet", "10.7.0.2"),
    again("Tunnel", "10.7.0.3"),
  ]) {
    assert.equal(await other.observeRoute(), null);
    assert.equal(other.calls.proxy.length + other.calls.dns.length, 0);
  }
});
test("discovery may omit unavailable WSS names, never STUN or every WSS", async () => {
  for (const fault of ["first", "empty", "stun", "all", "invalid"]) {
    const x = setup();
    const lookup = x.options.session.resolveHost;
    x.options.session.resolveHost = async (name) => {
      if (
        (fault === "all" && !name.startsWith("address")) ||
        (fault === "first" && name.startsWith("first")) ||
        (fault === "stun" && name.startsWith("address"))
      )
        throw Error("DNS");
      if (name.startsWith("first") && fault === "empty")
        return { endpoints: [] };
      if (name.startsWith("first") && fault === "invalid")
        return { endpoints: [{ family: "ipv4", address: "127.0.0.1" }] };
      return lookup(name);
    };
    if (fault === "first" || fault === "empty") {
      assert(await x.observeRoute());
      assert.deepEqual(x.signals(), [network.SIGNAL[1]]);
    } else assert.equal(await x.observeRoute(), null);
  }
});

test("Windows: verified direct path can send a final leave after local withdrawal", async () => {
  let attached = true;
  const x = setup({ platform: "win32", authorizePath: () => attached });
  x.routes.set("8.8.8.8", x.routes.get(V4));
  const before = await x.observeRoute("8.8.8.8");
  assert(before && x.peerOnly());
  attached = false;
  assert.deepEqual(await x.observeRoute("8.8.8.8"), before);
  x.routes.set(V4, { name: "en0" });
  assert.equal(await x.observeRoute(), null);
});
test("Windows: recheck the adapter between automatic proxy selection and DNS", async () => {
  const x = setup({ platform: "win32", authorizePath: () => true });
  x.options.session.resolveProxy = async () => {
    x.routes.set(V4, { name: "en0" });
    return "DIRECT";
  };
  assert.equal(await x.observeRoute(), null);
  assert.deepEqual(x.calls.dns, []);
});
test("DIRECT supersedes an unfinished discovery check, not the peer checks", async () => {
  const x = setup();
  x.routes.set("8.8.8.8", x.routes.get(V4));
  const first = await x.observeRoute("8.8.8.8");
  const { promise, reject } = Promise.withResolvers();
  x.options.session.resolveProxy = () => promise;
  const checking = x.observeRoute();
  await tick();
  assert(x.peerOnly());
  const direct = x.observeRoute("8.8.8.8");
  reject(Error("unavailable"));
  assert.deepEqual(await checking, first);
  assert.deepEqual(await direct, first);
  x.routes.delete("8.8.8.8");
  assert.equal(await x.observeRoute(), null);
});
for (const mode of ["AAAA only", "no DNS response"])
  test("skip unavailable optional WSS: " + mode, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const x = setup();
    x.routes.set(V6, null);
    x.routes.set(server6, null);
    const dns = x.options.session.resolveHost;
    x.options.session.resolveHost = async (name) =>
      name.startsWith("first")
        ? mode === "AAAA only"
          ? { endpoints: [{ family: "ipv6", address: server6 }] }
          : new Promise(() => {})
        : dns(name);
    const request = x.observeRoute();
    await tick();
    t.mock.timers.tick(3000);
    await tick();
    t.mock.timers.tick(2000);
    assert(await request);
    assert.deepEqual(x.signals(), [network.SIGNAL[1]]);
  });

test("STUN uses a preflighted numeric route and is not retained after close", async () => {
  for (const ipv6Only of [false, true]) {
    const x = setup();
    const lookup = x.options.session.resolveHost;
    x.options.session.resolveHost = async (name) => {
      const reply = await lookup(name);
      if (name.startsWith("address") && ipv6Only) reply.endpoints.shift();
      return reply;
    };
    assert(!x.stun());
    assert(await x.observeRoute());
    assert.equal(
      x.stun(),
      ipv6Only ? "stun:[" + server6 + "]:3478" : "stun:" + server + ":3478",
    );
    x.close();
    assert(!x.stun());
  }
});
