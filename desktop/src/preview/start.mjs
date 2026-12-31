import { app, Menu, clipboard, safeStorage, dialog } from "electron";
import { openTogetherWindow } from "../main/together-window.mjs";
import { configureRoomRendering } from "../main/together-rendering.mjs";
import { createDirectSecurityStore } from "../main/direct-security-store.mjs";

const check = process.argv.includes("--p2p-preview-check");
const rendering = configureRoomRendering(app, {
  onError: (message) => dialog.showErrorBox("Spectemus Simul", message),
});
let active;

function menu() {
  const copy = () => {
    if (!active) return;
    clipboard.writeText(active.stats.report());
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
          ...(rendering ? [rendering] : []),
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
  const bench = check ? await import("./self-check.mjs") : null;
  active = openTogetherWindow({
    connect: bench?.noNetwork,
    writeClipboard: bench?.capture,
    loadIdentity:
      bench?.identity ??
      (() =>
        createDirectSecurityStore({
          userDataPath: app.getPath("userData"),
          safeStorageImpl: safeStorage,
        }).loadOrCreateHostIdentity()),
  });
  const win = active.window;
  win.webContents.once("render-process-gone", () => app.quit());
  app.on("second-instance", () => {
    if (!win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
  await active.ready;
  if (bench) {
    await bench.verify(win, active.stats);
    app.exit(0);
  }
}
app.on("before-quit", () => {
  active?.dispose();
});
app.on("window-all-closed", () => app.quit());
if (!app.requestSingleInstanceLock()) app.exit(check ? 1 : 0);
else {
  if (check) setTimeout(() => app.exit(2), 30000).unref();
  void start().catch(() => {
    if (!check)
      dialog.showErrorBox(
        "Spectemus Simul P2P RC",
        "Не удалось открыть приложение.",
      );
    app.exit(1);
  });
}
