import { createHash } from "node:crypto";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import {
  canonicalAddress,
  isGlobalAddress,
  isPrivateGateway,
} from "./direct-address.mjs";
import { systemPath } from "./p2p-system-path.mjs";

// Numeric references for OS route selection only. No application packet is
// sent to either address. A session must not switch adapters or IP families.
const V4 = "1.1.1.1",
  V6 = "2606:4700:4700::1111";
function requirePath(condition) {
  if (!condition) throw Error("ROUTE_UNVERIFIED");
}

function destinations(network) {
  // Main supplies the immutable application profile (SPS-753). No IPC DTO
  // or invitation is accepted as configuration by the observer.
  const stun = /^stun:([a-z0-9.-]+):3478$/.exec(network.STUN)?.[1];
  requirePath(
    stun &&
      Array.isArray(network.SIGNAL) &&
      network.SIGNAL.length > 0 &&
      network.SIGNAL.length <= 4,
  );
  const items = network.SIGNAL.map((item) => {
    const url = new URL(item);
    requirePath(url.protocol === "wss:" && item === url.origin && !url.port);
    return url;
  });
  const result = [new URL("https://" + stun), ...items];
  for (const url of result)
    requirePath(/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname));
  return result;
}

function allowedSources(interfaces, name, ipv6) {
  const sources = new Set();
  for (const entry of interfaces[name] ?? []) {
    if (entry.internal || entry.scopeid || entry.address.includes("%"))
      continue;
    const ip = canonicalAddress(entry.address);
    if (!ip || /^(?:127\.|0\.|169\.254\.|::1?$|::ffff:|fe[89ab]|ff)/i.test(ip))
      continue;
    if (isIP(ip) === 4 || ipv6) sources.add(ip);
  }
  const addresses = [...sources].sort();
  requirePath(
    addresses.length <= 32 &&
      addresses.some((ip) => isIP(ip) === 4) &&
      (!ipv6 || addresses.some((ip) => isIP(ip) === 6)),
  );
  return addresses;
}

async function currentPath({ path, interfaces, platform, requireVpn }, signal) {
  const [v4, v6] = await Promise.all([path(V4, signal), path(V6, signal)]);
  signal.throwIfAborted();
  requirePath(v4?.name && (v6 === null || v6?.name === v4.name));
  // Positive indication of a tunnel, NOT an assertion about a VPN product.
  // Never infer VPN from an arbitrary Windows adapter name.
  const vpn = platform === "darwin" && /^utun\d+$/.test(v4.name);
  requirePath(!requireVpn || vpn);
  const addresses = allowedSources(interfaces(), v4.name, !!v6);
  for (const route of [v4, v6]) {
    if (route?.source) requirePath(addresses.includes(route.source));
  }
  // IPv4/IPv6 paths include the selected source on Windows and next hop on
  // macOS. Their raw identity stays inside main.
  const signature = createHash("sha256")
    .update(JSON.stringify([platform, v4, v6, addresses]))
    .digest("hex");
  return { signature, vpn, addresses, name: v4.name, ipv6: !!v6 };
}

async function resolveTargets(session, nodes, signal) {
  const results = await Promise.all(
    nodes.map(async ({ hostname }, index) => {
      // STUN (index 0) is mandatory. A missing optional WSS name must
      // disappear from BOTH the client configuration and the network policy.
      let reply, timer;
      try {
        const lookup = session.resolveHost(hostname);
        // Optional discovery must leave time for path checks before the
        // global deadline. A late answer cannot add an unverified endpoint.
        reply =
          index === 0
            ? await lookup
            : await Promise.race([
                lookup,
                new Promise((resolve) => {
                  timer = setTimeout(() => resolve({ endpoints: [] }), 2000);
                }),
              ]);
      } catch (error) {
        signal.throwIfAborted();
        if (index > 0) return [];
        throw error;
      } finally {
        clearTimeout(timer);
      }
      signal.throwIfAborted();
      const { endpoints } = reply;
      if (index > 0 && Array.isArray(endpoints) && !endpoints.length) return [];
      requirePath(
        Array.isArray(endpoints) && endpoints.length && endpoints.length <= 12,
      );
      return endpoints.map(({ address, family }) => {
        requirePath(
          isGlobalAddress(address) && family === "ipv" + isIP(address),
        );
        return canonicalAddress(address);
      });
    }),
  );
  const addresses = [...new Set(results.flat())];
  requirePath(addresses.length <= 24);
  return { addresses, results };
}

async function checkTargets({ addresses, results }, base, path, signal) {
  const reachable = new Map();
  // Bound process/socket fanout even if DNS returned many answers.
  for (let i = 0; i < addresses.length; i += 4) {
    signal.throwIfAborted();
    await Promise.all(
      addresses.slice(i, i + 4).map(async (ip) => {
        const current = await path(ip, signal);
        signal.throwIfAborted();
        if (isIP(ip) === 6 && !base.ipv6) {
          requirePath(current === null);
          return;
        }
        requirePath(
          current?.name === base.name &&
            (!current.source || base.addresses.includes(current.source)),
        );
        reachable.set(ip, current);
      }),
    );
  }
  const usable = results.map((group) => group.some((ip) => reachable.has(ip)));
  requirePath(usable[0] && usable.slice(1).some(Boolean));
  // WebRTC would otherwise do a second, independent lookup. Use only a
  // numeric STUN endpoint that passed the same OS check, preferring IPv4.
  const allowed = results[0].filter((ip) => reachable.has(ip));
  const address = allowed.find((ip) => isIP(ip) === 4) ?? allowed[0];
  const stun =
    "stun:" + (isIP(address) === 6 ? "[" + address + "]" : address) + ":3478";
  return {
    paths: addresses.map((ip) => reachable.get(ip) ?? null),
    usable,
    stun,
  };
}

export function createRouteObserver({
  network,
  session,
  requireVpn = false,
  authorizePath,
  platform = process.platform,
  path = systemPath(platform),
  interfaces = networkInterfaces,
}) {
  const nodes = destinations(network);
  const options = { path, interfaces, platform, requireVpn };
  const controller = new AbortController();
  const { signal } = controller;
  let previous,
    targets,
    pending,
    peer,
    peerRoute,
    endDiscovery,
    signals,
    stun,
    direct = false;

  async function discovery(start) {
    const proxies = await Promise.all(
      nodes.map((url) => session.resolveProxy(url.href)),
    );
    signal.throwIfAborted();
    if (direct) return;
    requirePath(proxies.every((proxy) => proxy === "DIRECT"));
    if (!targets) {
      // Proxy selection can outlive an adapter switch. Do not start DNS
      // from the old observation in that case.
      if (platform === "win32") {
        requirePath(
          (await currentPath(options, signal)).signature === start.signature,
        );
      }
      targets = await resolveTargets(session, nodes, signal);
    }
    const {
      paths,
      usable,
      stun: endpoint,
    } = await checkTargets(targets, start, path, signal);
    if (!direct) stun ??= endpoint;
    if (!direct)
      signals ??= nodes
        .slice(1)
        .filter((_, i) => usable[i + 1])
        .map((url) => url.origin);
    return paths;
  }
  async function inspect() {
    const start = await currentPath(options, signal);
    requirePath(!previous || previous.base === start.signature);
    // On Windows a tunnel cannot be reliably identified from the adapter name.
    // Check continuity in main BEFORE Chrome can resolve proxies or DNS.
    // Only a new wire needs the room controller's consent. The same
    // pinned path remains checked for a final leave after local withdrawal.
    if (!previous && platform === "win32" && authorizePath)
      requirePath(authorizePath(start.signature) === true);
    let paths;
    if (!direct) {
      // An in-flight monitor must not keep depending on retired WSS
      // endpoints after DIRECT. Still verify the base and the peer below.
      const retired = new Promise((resolve) => {
        endDiscovery = resolve;
      });
      try {
        paths = await Promise.race([discovery(start), retired]);
      } finally {
        endDiscovery = undefined;
      }
    }
    signal.throwIfAborted();
    if (peer) {
      const current = await path(peer, signal);
      requirePath(
        current?.name === start.name &&
          (!current.source || start.addresses.includes(current.source)),
      );
      const route = JSON.stringify(current);
      requirePath(!peerRoute || peerRoute === route);
      peerRoute = route;
    }
    const end = await currentPath(options, signal);
    requirePath(start.signature === end.signature);
    const signature = direct
      ? previous.all
      : createHash("sha256")
          .update(JSON.stringify([end.signature, paths]))
          .digest("hex");
    requirePath(!previous || signature === previous.all);
    previous = { base: end.signature, all: signature };
    return {
      verified: true,
      signature,
      vpn: end.vpn,
      addresses: end.addresses,
    };
  }
  function close() {
    controller.abort();
  }
  function observeRoute(address) {
    if (signal.aborted) return Promise.resolve(null);
    if (address !== undefined) {
      const ip = canonicalAddress(address);
      if (
        !ip ||
        (!isGlobalAddress(ip) && !isPrivateGateway(ip)) ||
        (peer && peer !== ip)
      ) {
        close();
        return Promise.resolve(null);
      }
      if (!peer) {
        peer = ip;
        // A pre-join lookup must never authorise the actual peer.
        if (pending) return pending.then(() => observeRoute(address));
      }
    }
    if (pending) return pending;
    const timeout = setTimeout(close, 5000);
    const cancelled = new Promise((resolve) => {
      signal.onabort = () => resolve(null);
    });
    pending = Promise.race([inspect(), cancelled])
      .catch(() => {
        close();
        return null;
      })
      .finally(() => {
        clearTimeout(timeout);
        signal.onabort = null;
        pending = undefined;
      });
    return pending;
  }
  return {
    observeRoute,
    close,
    stun() {
      return previous && !signal.aborted ? stun : undefined;
    },
    signals() {
      return previous && !signal.aborted ? signals : undefined;
    },
    peerOnly() {
      if (signal.aborted || !previous || !peerRoute || !peer) return false;
      direct = true;
      endDiscovery?.();
      return true;
    },
  };
}

// Main-process composition only. Do not spread an IPC request over this API.
export function createRoutedProbeAccess(
  createProbeAccess,
  { session, network, requireVpn, consent, expiresAt, env, authorizePath },
  observe = createRouteObserver,
) {
  const observer = observe({
    session,
    network,
    requireVpn,
    authorizePath,
  });
  const access = createProbeAccess({
    env,
    consent,
    expiresAt,
    observeRoute: observer.observeRoute,
  });
  if (!access) {
    observer.close();
    return null;
  }
  return {
    async check(ip) {
      const result = await access.check(ip);
      return result && observer.signals()?.length && observer.stun()
        ? { ...result, signals: observer.signals(), stun: observer.stun() }
        : null;
    },
    peerOnly: observer.peerOnly,
    close() {
      observer.close();
      access.close();
    },
  };
}
