import { app, Menu, clipboard, safeStorage, dialog } from "electron";
import { openTogetherWindow } from "../main/together-window.mjs";
import { createDirectSecurityStore } from "../main/direct-security-store.mjs";
import { previewDiagnostics } from "./diagnostics.mjs";

const check = process.argv.includes("--p2p-preview-check");
const stats = previewDiagnostics();
let active;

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
  const bench = check ? await import("./self-check.mjs") : null;
  active = openTogetherWindow({
    stats,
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
    await bench.verify(win, stats);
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
        "Spectemus P2P Preview",
        "Не удалось запустить тестовую сборку.",
      );
    app.exit(1);
  });
}
