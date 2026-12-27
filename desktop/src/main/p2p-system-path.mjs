import { execFile } from "node:child_process";
import { createSocket } from "node:dgram";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { canonicalAddress } from "./direct-address.mjs";

const exec = promisify(execFile);

// Never pass a hostname, URL or untrusted option to a route lookup.
export async function darwinPath(address, signal, run = exec) {
  const family = isIP(address);
  if (!family || address.includes("%")) throw Error("BAD_ADDRESS");
  let output;
  try {
    const { stdout } = await run(
      "/sbin/route",
      ["-n", "get", ...(family === 6 ? ["-inet6"] : []), address],
      {
        encoding: "utf8",
        timeout: 1400,
        maxBuffer: 16384,
        signal,
        env: { LC_ALL: "C" },
      },
    );
    output = stdout;
  } catch (error) {
    // Only an explicit lack of a route is optional for IPv6. Permissions,
    // a hung command and unexpected output must not become "IPv4 only".
    if (
      family === 6 &&
      !signal?.aborted &&
      !error.killed &&
      /(?:not in table|network is unreachable|no route to host)/i.test(
        error.stderr ?? "",
      )
    )
      return null;
    throw Error("NO_ROUTE");
  }
  const name = /^\s*interface:\s*(\S+)\s*$/m.exec(output)?.[1];
  const flags = /^\s*flags:\s*<([^>]+)>/m.exec(output)?.[1]?.split(",");
  if (
    !name ||
    name.startsWith("lo") ||
    !flags?.includes("UP") ||
    flags.includes("REJECT") ||
    flags.includes("BLACKHOLE")
  )
    throw Error("NO_ROUTE");
  return { name, gateway: /^\s*gateway:\s*(\S+)\s*$/m.exec(output)?.[1] ?? "" };
}

// Winsock selects the source address. No bind, no send, no parsing localized
// command output. An ambiguous source address cannot identify an adapter.
export async function windowsPath(
  address,
  signal,
  socket = createSocket,
  interfaces = networkInterfaces,
) {
  const family = isIP(address);
  if (!family || address.includes("%")) throw Error("BAD_ADDRESS");
  signal?.throwIfAborted();
  const udp = socket(family === 4 ? "udp4" : "udp6");
  let timer, abort;
  try {
    await new Promise((resolve, reject) => {
      abort = () => reject(Error("ROUTE_TIMEOUT"));
      timer = setTimeout(abort, 1400);
      signal?.addEventListener("abort", abort, { once: true });
      udp.once("error", reject);
      // dgram can report a failed route through the connect callback instead
      // of emitting "error". Never treat that callback as a successful bind.
      udp.connect(3478, address, (error) =>
        error ? reject(error) : resolve(),
      );
    });
    const source = canonicalAddress(udp.address().address);
    if (!source || isIP(source) !== family) throw Error("NO_ROUTE");
    const names = Object.entries(interfaces()).filter(([, ips]) =>
      ips?.some(
        (ip) => !ip.internal && canonicalAddress(ip.address) === source,
      ),
    );
    if (names.length !== 1) throw Error("NO_ROUTE");
    return { name: names[0][0], source };
  } catch (error) {
    if (family === 6 && error.code === "ENETUNREACH" && !signal?.aborted)
      return null;
    throw Error("NO_ROUTE");
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    try {
      udp.close();
    } catch {
      /* a failed connect may already have closed */
    }
  }
}

export function systemPath(platform) {
  if (platform === "darwin") return darwinPath;
  if (platform === "win32") return windowsPath;
  return () => {
    throw Error("UNSUPPORTED_PLATFORM");
  };
}
