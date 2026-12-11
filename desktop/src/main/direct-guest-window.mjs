import { createDirectGuestEntry } from "./direct-guest-entry.mjs";
import { openDirectWindow } from "./direct-window.mjs";

export function openDirectGuestWindow() {
  return openDirectWindow({
    mode: "guest",
    title: "Spectemus Simul — Прямое подключение",
    commands: [
      ["snapshot", 0],
      ["preview", 1],
      ["join", 1],
      ["retry", 0],
      ["reset", 0],
    ],
    createEntry: (publish) => createDirectGuestEntry({ publish }),
  });
}
