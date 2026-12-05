import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectAddresses,
  isGlobalAddress,
  canonicalAddress,
} from "./direct-network.mjs";

export async function startReachabilityProbe({
  bindAddress,
  advertisedAddress = bindAddress,
  port = 0,
  publicPort,
  timeoutMs = 120_000,
  externalPeer = isGlobalAddress,
  ownAddresses = collectAddresses().map((item) => item.address),
}) {
  if (
    !isIP(bindAddress ?? "") ||
    !isGlobalAddress(advertisedAddress) ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 120_000 ||
    (publicPort !== undefined &&
      (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535))
  )
    throw new Error("Некорректный bind/public address, порт или timeout");
  const path = `/direct-probe/${randomBytes(24).toString("base64url")}`;
  const localAddresses = new Set(
    ownAddresses.map(canonicalAddress).filter(Boolean),
  );
  let timer,
    expectedHost,
    ended = false,
    finishResult;
  const result = new Promise((done) => {
    finishResult = done;
  });
  const finish = (status) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    server.close();
    setTimeout(() => server.closeAllConnections(), 100).unref();
    finishResult({
      status,
      tlsVerified: false,
      guestIdentityVerified: false,
      distinctNetworkVerified: false,
    });
  };
  const server = createServer(
    { headersTimeout: 3_000, requestTimeout: 3_000, maxHeaderSize: 4096 },
    (request, response) => {
      response.setHeader("Connection", "close");
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      response.setHeader("X-Content-Type-Options", "nosniff");
      if (
        ended ||
        request.method !== "GET" ||
        request.url !== path ||
        request.headers.host !== expectedHost ||
        request.headers["content-length"] ||
        request.headers["transfer-encoding"]
      ) {
        response.writeHead(404).end();
        return;
      }
      const peer = request.socket.remoteAddress;
      if (
        !externalPeer(peer) ||
        localAddresses.has(canonicalAddress(peer)) ||
        canonicalAddress(peer) === canonicalAddress(advertisedAddress)
      ) {
        response
          .writeHead(403)
          .end("Локальная проверка не засчитывается как внешняя.\n");
        return;
      }
      response.once("finish", () => finish("EXTERNAL_REQUEST_OBSERVED"));
      response.end(
        "Проверочный запрос дошёл до компьютера хоста. Это не защищённая комната и не проверка личности.\n",
      );
    },
  );
  server.maxConnections = 8;
  server.keepAliveTimeout = 1_000;
  server.setTimeout(3_000, (socket) => socket.destroy());
  server.on("clientError", (_error, socket) =>
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n"),
  );
  await new Promise((done, reject) => {
    server.once("error", reject);
    server.listen(
      { host: bindAddress, port, ipv6Only: isIP(bindAddress) === 6 },
      done,
    );
  });
  const address = advertisedAddress.includes(":")
    ? `[${advertisedAddress}]`
    : advertisedAddress;
  const advertisedPort = publicPort ?? server.address().port;
  const url = new URL(`http://${address}:${advertisedPort}${path}`);
  expectedHost = url.host;
  timer = setTimeout(() => finish("NO_EXTERNAL_REQUEST_OBSERVED"), timeoutMs);
  return {
    url: url.toString(),
    port: server.address().port,
    result,
    stop: () => finish("STOPPED"),
  };
}

export function parseProbeOptions(args, addresses = collectAddresses()) {
  const values = args[0] === "--" ? args.slice(1) : args;
  const options = {};
  let listen = false;
  for (let index = 0; index < values.length; index += 1) {
    if (values[index] === "--listen" && !listen) {
      listen = true;
      continue;
    }
    const key = {
      "--bind": "bindAddress",
      "--public-address": "advertisedAddress",
      "--port": "port",
      "--public-port": "publicPort",
    }[values[index]];
    const value = values[++index];
    if (!key || !value || options[key] !== undefined)
      throw new Error("Некорректные аргументы direct:probe");
    if (key === "port" || key === "publicPort") {
      if (!/^\d+$/.test(value)) throw new Error("Порт должен быть числом");
      options[key] = Number(value);
    } else options[key] = value;
  }
  if (
    !listen ||
    !addresses.some((item) => item.address === options.bindAddress)
  )
    throw new Error(
      "Нужны --listen и --bind с конкретным адресом своего сетевого интерфейса (не loopback)",
    );
  if (!isGlobalAddress(options.advertisedAddress ?? options.bindAddress))
    throw new Error(
      "Нужен глобальный адрес хоста; private/CGNAT/documentation адрес не подходит",
    );
  return options;
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const session = await startReachabilityProbe(
      parseProbeOptions(process.argv.slice(2)),
    );
    console.log(
      "Временная HTTP-проба на 120 секунд: без фильма, учётных данных и настройки роутера. Это НЕ приглашение в комнату.",
    );
    console.log(
      `Проверочная ссылка для браузера из другой сети: ${session.url}`,
    );
    const stop = () => session.stop();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log(JSON.stringify(await session.result));
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  } catch {
    console.error(
      "Проба не запущена: проверьте direct:doctor, явный --listen, локальный --bind и глобальный адрес. Порты и firewall автоматически не менялись.",
    );
    process.exitCode = 1;
  }
}
