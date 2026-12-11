import { createDirectHostRoom } from "./direct-host-room.mjs";
import { openDirectWindow } from "./direct-window.mjs";

export function openDirectHostWindow(dependencies) {
  return openDirectWindow({
    mode: "host",
    title: "Spectemus Simul — Прямая комната",
    commands: [
      ["settings", 0],
      ["snapshot", 0],
      ["start", 1],
      ["issue", 0],
      ["copy", 2],
      ["revoke", 1],
      ["stop", 0],
    ],
    createEntry: (publish) =>
      createDirectHostRoom({ ...dependencies, publish }),
  });
}
