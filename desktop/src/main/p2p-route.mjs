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
    nodes.map(async ({ hostname }) => {
      const { endpoints } = await session.resolveHost(hostname);
      signal.throwIfAborted();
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
  requirePath(results.every((group) => group.some((ip) => reachable.has(ip))));
  return addresses.map((ip) => reachable.get(ip) ?? null);
}

export function createRouteObserver({
  network,
  session,
  requireVpn = false,
  platform = process.platform,
  path = systemPath(platform),
  interfaces = networkInterfaces,
}) {
  const nodes = destinations(network);
  const options = { path, interfaces, platform, requireVpn };
  const controller = new AbortController();
  const { signal } = controller;
  let previous, targets, pending, peer, peerRoute;

  async function inspect() {
    const start = await currentPath(options, signal);
    requirePath(!previous || previous.base === start.signature);
    const proxies = await Promise.all(
      nodes.map((url) => session.resolveProxy(url.href)),
    );
    signal.throwIfAborted();
    requirePath(proxies.every((proxy) => proxy === "DIRECT"));
    // Retain address observations for this short probe. Monitoring does not
    // reconnect discovery sockets or require a DNS lookup after peer join.
    targets ??= await resolveTargets(session, nodes, signal);
    const destinations = await checkTargets(targets, start, path, signal);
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
    const signature = createHash("sha256")
      .update(JSON.stringify([end.signature, destinations]))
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
  return { observeRoute, close };
}

// Main-process composition only. Do not spread an IPC request over this API.
export function createRoutedProbeAccess(
  createProbeAccess,
  { session, network, requireVpn, consent, expiresAt, env },
) {
  const observer = createRouteObserver({ session, network, requireVpn });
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
    check: access.check,
    close() {
      observer.close();
      access.close();
    },
  };
}
