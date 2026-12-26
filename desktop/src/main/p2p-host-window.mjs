import { openDirectWindow } from "./direct-window.mjs";
import { createGuestEntry, createHostEntry } from "./p2p-entry.mjs";
import { openWire } from "./p2p-wire.mjs";

export function p2pHostEnabled(env = process.env) {
  return env.SPECTEMUS_P2P_PROBE === "1";
}

export function openP2pGuestWindow({ env, connect = openWire } = {}) {
  if (!p2pHostEnabled(env)) return;
  return openDirectWindow({
    mode: "p2p-guest",
    title: "Spectemus Simul · Вход по приглашению",
    commands: [
      ["snapshot", 0],
      ["preview", 2],
      ["appended", 3],
      ["failVideo", 1],
      ["confirm", 2],
      ["stop", 0],
    ],
    createEntry: (publish, deliver) =>
      createGuestEntry({ env, connect, publish, deliver }),
  });
}

export function openP2pHostWindow({
  env,
  loadIdentity,
  writeClipboard,
  connect = openWire,
}) {
  if (!p2pHostEnabled(env)) return;
  return openDirectWindow({
    mode: "p2p-host",
    title: "Spectemus Simul · Приглашение P2P",
    commands: [
      ["start", 0],
      ["snapshot", 0],
      ["issue", 1],
      ["copy", 1],
      ["qr", 1],
      ["revoke", 1],
      ["wait", 2],
      ["sendPart", 3],
      ["failVideo", 1],
      ["decide", 2],
      ["cancel", 0],
      ["stop", 0],
    ],
    createEntry: (publish) =>
      createHostEntry({ env, connect, loadIdentity, writeClipboard, publish }),
  });
}
