import { spawn } from "node:child_process";
import electron from "electron";
import { buildWire } from "./build-p2p.mjs";

const role = process.argv[2];
if (!["guest", "host"].includes(role))
  throw Error("Укажите роль host или guest.");
await buildWire();
const child = spawn(electron, role === "guest" ? [".", "--p2p-guest"] : ["."], {
  env: { ...process.env, SPECTEMUS_P2P_PROBE: "1" },
  stdio: "inherit",
});
child.once("exit", (status) => {
  process.exitCode = status ?? 1;
});
