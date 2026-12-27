import { P2P_BUILD } from "../preview/diagnostics.mjs";
import { build } from "esbuild";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyFile } from "node:fs/promises";
const main = fileURLToPath(new URL("../main/", import.meta.url));
export async function buildWire({
  dir = join(main, "../../dist"),
  local,
} = {}) {
  const page = join(dir, "p2p-wire.html");
  await build({
    entryPoints: [join(main, "p2p-wire-view.mjs")],
    bundle: true,
    format: "iife",
    platform: "browser",
    outfile: join(dir, "p2p-wire.js"),
    plugins: local
      ? [
          {
            name: "loopback",
            setup(b) {
              b.onLoad({ filter: /p2p-network\.mjs$/ }, () => ({
                contents:
                  "export const STUN=" +
                  JSON.stringify(local.stun) +
                  ";export const SIGNAL=" +
                  JSON.stringify([local.signal]) +
                  ";",
              }));
            },
          },
        ]
      : [],
  });
  await copyFile(join(main, "p2p-wire.html"), page);
  return page;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await buildWire();
  await build({
    entryPoints: [join(main, "../../../frontend/src/direct.tsx")],
    bundle: true,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    minify: true,
    define: {
      __P2P_BUILD__: JSON.stringify(P2P_BUILD),
      "process.env.NODE_ENV": '"production"',
    },
    outfile: join(main, "../../dist/room.js"),
  });
  await copyFile(
    join(main, "together.html"),
    join(main, "../../dist/room.html"),
  );
}
