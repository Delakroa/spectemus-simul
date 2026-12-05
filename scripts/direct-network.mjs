import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const excluded4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
])
  excluded4.addSubnet(network, prefix, "ipv4");
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const excluded6 = new BlockList();
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
])
  excluded6.addSubnet(network, prefix, "ipv6");
const private4 = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
])
  private4.addSubnet(network, prefix, "ipv4");

export function isGlobalAddress(address) {
  // A zone identifier is local to one machine, not a routable invitation host.
  // WHATWG URL also rejects scoped IPv6; exclude it before opening a listener.
  if (typeof address !== "string" || address.includes("%")) return false;
  const family = isIP(address ?? "");
  try {
    return family === 4
      ? !excluded4.check(address, "ipv4")
      : family === 6 &&
          global6.check(address, "ipv6") &&
          !excluded6.check(address, "ipv6");
  } catch {
    return false;
  }
}
export function canonicalAddress(address) {
  if (!isIP(address ?? "")) return null;
  try {
    const host = new URL(
      `http://${address.includes(":") ? `[${address}]` : address}/`,
    ).hostname;
    return host.replace(/^\[|\]$/g, "");
  } catch {
    return null;
  }
}
export function isPrivateGateway(address) {
  return isIP(address ?? "") === 4 && private4.check(address, "ipv4");
}

export function collectAddresses(interfaces = networkInterfaces()) {
  return Object.entries(interfaces).flatMap(([name, values]) =>
    (values ?? [])
      .filter((item) => !item.internal && isIP(item.address))
      .map((item) => ({
        interface: name,
        address: item.address,
        family: isIP(item.address),
        globalCandidate: isGlobalAddress(item.address),
      })),
  );
}

export async function readDefaultGateway(
  platform = process.platform,
  execute = execFileAsync,
) {
  const commands = {
    darwin: ["/sbin/route", ["-n", "get", "default"]],
    linux: ["ip", ["-4", "route", "show", "default"]],
    win32: [
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric | Select-Object -First 1).NextHop",
      ],
    ],
  };
  const command = commands[platform];
  if (!command) return null;
  try {
    const { stdout } = await execute(command[0], command[1], {
      timeout: 3_000,
      maxBuffer: 16_384,
      windowsHide: true,
    });
    const value =
      platform === "darwin"
        ? /\bgateway:\s*(\S+)/.exec(stdout)?.[1]
        : platform === "linux"
          ? /\bdefault\s+via\s+(\S+)/.exec(stdout)?.[1]
          : stdout.trim();
    return isPrivateGateway(value) ? value : null;
  } catch {
    return null;
  }
}

export function parseNatPmpAddress(packet) {
  if (packet.length !== 12 || packet[0] !== 0 || packet[1] !== 128) return null;
  if (packet.readUInt16BE(2) !== 0) return { status: "ROUTER_REFUSED" };
  const address = [...packet.subarray(8, 12)].join(".");
  return {
    status: isGlobalAddress(address)
      ? "ROUTER_REPORTS_GLOBAL_IPV4"
      : "ROUTER_REPORTS_NON_GLOBAL_IPV4",
    address,
  };
}

export async function queryNatPmpAddress({
  gateway,
  port = 5351,
  timeoutMs = 1_000,
}) {
  // Opcode 0 only: read external address. No MAP request is implemented.
  if (!isPrivateGateway(gateway) && gateway !== "127.0.0.1")
    throw new Error("NAT-PMP query accepts a local gateway IP only");
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 10_000
  )
    throw new Error("Invalid NAT-PMP port/timeout");
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ status: "ROUTER_NO_RESPONSE" }),
      timeoutMs,
    );
    socket.once("error", () => finish({ status: "ROUTER_QUERY_FAILED" }));
    socket.on("message", (data, remote) => {
      if (remote.address !== gateway || remote.port !== port) return;
      const parsed = parseNatPmpAddress(data);
      if (parsed) finish(parsed);
    });
    socket.send(Buffer.from([0, 0]), port, gateway, (error) => {
      if (error) finish({ status: "ROUTER_QUERY_FAILED" });
    });
  });
}

export function buildNetworkReport(
  addresses,
  router = { status: "NOT_QUERIED" },
  showAddresses = false,
) {
  const candidates = addresses.filter((item) => item.globalCandidate);
  return {
    schemaVersion: 1,
    reachability: "NOT_EXTERNALLY_VERIFIED",
    browserTrust: "NOT_ASSESSED",
    routeState: candidates.length
      ? "GLOBAL_INTERFACE_CANDIDATE"
      : router.status === "ROUTER_REPORTS_GLOBAL_IPV4"
        ? "ROUTER_MAPPING_REQUIRED_OR_UNVERIFIED"
        : "NO_GLOBAL_ADDRESS_CONFIRMED",
    counts: {
      ipv4: addresses.filter((item) => item.family === 4).length,
      ipv6: addresses.filter((item) => item.family === 6).length,
      globalCandidates: candidates.length,
    },
    router: showAddresses ? router : { status: router.status },
    ...(showAddresses ? { addresses } : {}),
    externalServicesUsed: false,
    routerSettingsChanged: false,
  };
}
