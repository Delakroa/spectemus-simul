import { lstatSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The software profile is a process-wide startup option, not a window setting.
// The packaged desktop and standalone preview must use the same default.
// Each app keeps its own opt-out in its own Electron profile.
export function configureRoomRendering(
  app,
  { platform = process.platform, onError } = {},
) {
  if (platform !== "win32") return;
  const flag = "disable-gpu";
  const marker = join(app.getPath("userData"), "room-rendering-override");
  function overridden() {
    const stat = lstatSync(marker, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile() || stat.size !== 0) throw Error("Invalid preference");
    return true;
  }
  let selected = true;
  try {
    selected = !overridden();
  } catch {
    // An unreadable preference must not prevent startup.
  }
  const forced = app.commandLine.hasSwitch(flag);
  if (!forced && selected) {
    // Composition alone still dropped frames on Windows with a full
    // buffer. Use the same switch pair as the software control run.
    app.commandLine.appendSwitch(flag);
    if (!app.commandLine.hasSwitch("disable-gpu-compositing"))
      app.commandLine.appendSwitch("disable-gpu-compositing");
  }
  return {
    label: "Совместимый вывод видео (после перезапуска)",
    type: "checkbox",
    enabled: !forced,
    checked: forced || selected,
    click(item) {
      try {
        const override = !item.checked;
        if (override !== overridden()) {
          if (override) writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
          else unlinkSync(marker);
        }
        selected = item.checked;
      } catch {
        item.checked = selected;
        onError?.("Не удалось сохранить режим вывода видео.");
      }
    },
  };
}
