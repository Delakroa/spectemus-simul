import { BrowserWindow } from "electron";
import { fileURLToPath } from "node:url";
export function openDirectWindow({ mode, title, commands, createEntry }) {
  const page = new URL(`./direct-${mode}.html`, import.meta.url);
  const preload = fileURLToPath(
    new URL(`./direct-${mode}-preload.cjs`, import.meta.url),
  );
  const prefix = `direct-${mode}`;
  const window = new BrowserWindow({
    title,
    width: 650,
    height: 590,
    minWidth: 450,
    minHeight: 450,
    show: false,
    webPreferences: {
      preload,
      partition: `spectemus-${prefix}`,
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
  const entry = createEntry(
    (state) => contents.send(`${prefix}:state`, state),
    (id, seq, data) => contents.send(`${prefix}:part`, id, seq, data),
  );
  for (const [command, length] of commands) {
    contents.ipc.handle(`${prefix}:${command}`, (event, ...args) => {
      if (
        event.senderFrame !== contents.mainFrame ||
        event.senderFrame?.url !== page.href ||
        args.length !== length
      )
        return;
      return entry[command](...args);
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
