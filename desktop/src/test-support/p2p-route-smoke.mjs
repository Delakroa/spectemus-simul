// Inspect the current OS route, without contacting any resolver, WebRTC
// server or gateway. No process-wide or adapter settings are changed.
import assert from "node:assert/strict";
import { createRouteObserver } from "../main/p2p-route.mjs";

let direct = true;
const { observeRoute, close } = createRouteObserver({
  network: {
    SIGNAL: ["wss://signal.example.invalid"],
    STUN: "stun:address.example.invalid:3478",
  },
  session: {
    resolveProxy: async () =>
      direct ? "DIRECT" : "PROXY unavailable.invalid:80",
    resolveHost: async () => ({
      endpoints: [
        { family: "ipv4", address: "1.0.0.1" },
        { family: "ipv6", address: "2606:4700:4700::1001" },
      ],
    }),
  },
});

try {
  const first = await observeRoute();
  assert(first?.verified, "Не удалось подтвердить системный маршрут.");
  const again = await observeRoute();
  assert(again?.signature === first.signature, "Маршрут изменился.");
  direct = false;
  assert((await observeRoute()) === null, "Ожидалась блокировка прокси.");
  direct = true;
  assert((await observeRoute()) === null, "После отказа нужен новый допуск.");
  console.log(
    JSON.stringify({
      platform: process.platform,
      route: "verified",
      tunnelConfirmed: first.vpn,
      ipv6: first.addresses.some((ip) => ip.includes(":")),
      proxyRejected: true,
      staleAccessRejected: true,
    }),
  );
} finally {
  close();
}
