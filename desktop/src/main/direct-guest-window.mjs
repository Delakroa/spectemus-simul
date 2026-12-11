import { BrowserWindow } from "electron";
import { fileURLToPath } from "node:url";
import { createDirectGuestEntry } from "./direct-guest-entry.mjs";

const page = new URL("./direct-guest.html", import.meta.url);
const preload = fileURLToPath(
  new URL("./direct-guest-preload.cjs", import.meta.url),
);

export function openDirectGuestWindow() {
  const window = new BrowserWindow({
    title: "Spectemus Simul — Прямое подключение",
    width: 650,
    height: 590,
    minWidth: 450,
    minHeight: 450,
    show: false,
    webPreferences: {
      preload,
      partition: "spectemus-direct-guest",
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: false,
    },
  });
  const contents = window.webContents;
  contents.session.setPermissionRequestHandler(
    (_contents, _permission, callback) => callback(false),
  );
  contents.session.setPermissionCheckHandler(() => false);
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  for (const event of [
    "will-frame-navigate",
    "will-redirect",
    "will-attach-webview",
  ])
    contents.on(event, (ev) => ev.preventDefault());
  const entry = createDirectGuestEntry({
    publish: (state) => contents.send("direct-guest:state", state),
  });
  for (const [command, length, handler] of [
    ["snapshot", 0, entry.snapshot],
    ["preview", 1, entry.preview],
    ["join", 1, entry.join],
    ["retry", 0, entry.retry],
    ["reset", 0, entry.reset],
  ]) {
    contents.ipc.handle(`direct-guest:${command}`, (event, ...args) => {
      if (
        event.senderFrame !== contents.mainFrame ||
        event.senderFrame?.url !== page.href ||
        args.length !== length
      )
        return;
      return handler(...args);
    });
  }
  contents.once("render-process-gone", () => {
    if (!window.isDestroyed()) window.destroy();
  });
  window.once("closed", entry.dispose);
  void window
    .loadFile(fileURLToPath(page))
    .then(() => {
      if (!window.isDestroyed()) window.show();
    })
    .catch(() => {
      if (!window.isDestroyed()) window.destroy();
    });
  return { window, dispose: entry.dispose };
}
