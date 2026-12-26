import { openDirectWindow } from "./direct-window.mjs";
import { createP2pHostRoom } from "./p2p-host-room.mjs";

export function p2pHostEnabled(env = process.env) {
  return env.SPECTEMUS_P2P_PROBE === "1";
}

export function openP2pHostWindow({ env, loadIdentity, writeClipboard }) {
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
      ["stop", 0],
    ],
    createEntry: (publish) =>
      createP2pHostRoom({ loadIdentity, writeClipboard, publish }),
  });
}
