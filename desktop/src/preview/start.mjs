import {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  safeStorage,
  dialog,
} from "electron";
import {
  openP2pHostWindow,
  openP2pGuestWindow,
} from "../main/p2p-host-window.mjs";
import { openWire } from "../main/p2p-wire.mjs";
import { createDirectSecurityStore } from "../main/direct-security-store.mjs";
import { previewDiagnostics } from "./diagnostics.mjs";

const check = process.argv.includes("--p2p-preview-check");
const env = { SPECTEMUS_P2P_PROBE: "1" };
const stats = previewDiagnostics();
const page = new URL("./choose.html", import.meta.url);
let active,
  quitting = false;

function menu() {
  const copy = () => {
    clipboard.writeText(stats.report());
    void dialog.showMessageBox({
      message: "Диагностика скопирована",
      detail:
        "Только версия, платформа, роль, этапы и счётчики. Приглашение в буфере обмена заменено отчётом.",
    });
  };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
      {
        label: "Проверка",
        submenu: [
          { label: "Скопировать диагностику", click: copy },
          { role: "close", label: "Закрыть окно" },
          { role: "quit", label: "Выйти" },
        ],
      },
      { role: "editMenu", label: "Правка" },
    ]),
  );
}

async function start() {
  await app.whenReady();
  menu();
  const chooser = new BrowserWindow({
    width: 630,
    height: 540,
    minWidth: 450,
    minHeight: 470,
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: false,
    },
  });
  const wc = chooser.webContents;
  wc.session.setPermissionRequestHandler((_w, _p, cb) => cb(false));
  wc.session.setPermissionCheckHandler(() => false);
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-redirect", (e) => e.preventDefault());
  wc.on("will-attach-webview", (e) => e.preventDefault());
  wc.once("render-process-gone", () => app.quit());
  const bench = check ? await import("./self-check.mjs") : null;
  const connect = (options) =>
    stats.connect(bench?.noNetwork ?? openWire, options);
  wc.on("will-navigate", (event, url) => {
    event.preventDefault();
    if (check)
      console.log(
        "Preview: role navigation, trusted source",
        wc.getURL() === page.href,
      );
    if (active || quitting || wc.getURL() !== page.href) return;
    const role = ["host", "guest"].find(
      (name) => new URL(name, page).href === url,
    );
    if (!role) return;
    if (check) console.log("Preview: accepted role", role);
    stats.select(role);
    active =
      role === "guest"
        ? openP2pGuestWindow({ env, connect })
        : openP2pHostWindow({
            env,
            connect,
            loadIdentity:
              bench?.identity ??
              (() =>
                createDirectSecurityStore({
                  userDataPath: app.getPath("userData"),
                  safeStorageImpl: safeStorage,
                }).loadOrCreateHostIdentity()),
            writeClipboard: (value) => clipboard.writeText(value),
          });
    chooser.hide();
    active.window.once("closed", () => {
      active = undefined;
      if (!quitting && !chooser.isDestroyed()) chooser.show();
    });
  });
  app.on("second-instance", () => {
    const win = active?.window ?? chooser;
    if (!win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  // Load exactly the canonical file URL used in the navigation allowlist.
  await chooser.loadURL(page.href);
  chooser.show();
  if (bench) {
    await bench.verify(chooser, () => active?.window, stats);
    app.exit(0);
  }
}
app.on("before-quit", () => {
  quitting = true;
  active?.dispose();
});
app.on("window-all-closed", () => app.quit());
if (!app.requestSingleInstanceLock()) app.exit(check ? 1 : 0);
else {
  if (check) setTimeout(() => app.exit(2), 30000).unref();
  void start().catch(() => {
    if (!check)
      dialog.showErrorBox(
        "Spectemus P2P Preview",
        "Не удалось запустить тестовую сборку.",
      );
    app.exit(1);
  });
}
