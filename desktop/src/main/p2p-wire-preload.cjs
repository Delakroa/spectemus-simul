const { contextBridge, ipcRenderer: ipc } = require("electron");
contextBridge.exposeInMainWorld("wire", {
  config: () => ipc.invoke("wire:config"),
  check: (address) => ipc.invoke("wire:check", address),
  exchange: (command) => ipc.invoke("wire:exchange", command),
  onDecision: (fn) => ipc.once("wire:decision", () => fn()),
  state: (code) => ipc.send("wire:state", code),
});
