const { contextBridge, ipcRenderer: ipc } = require("electron");
contextBridge.exposeInMainWorld("wire", {
  onEnable: (fn) => ipc.once("wire:enable", () => fn()),
  onPost: (fn) => ipc.on("wire:post", (_event, data) => fn(data)),
  conversation: (kind, data) => ipc.send("wire:in", kind, data),
  onConversation: (kind, send) =>
    ipc.on("wire:" + kind, (_event, id, data) => {
      void send(data).then((ok) => {
        if (id) ipc.send("wire:sent", id, ok === true);
      });
    }),
  permit: () => ipc.invoke("wire:permit"),
  receive: (frame) => ipc.invoke("wire:media", frame),
  config: () => ipc.invoke("wire:config"),
  check: (address) => ipc.invoke("wire:check", address),
  exchange: (command) => ipc.invoke("wire:exchange", command),
  onDecision: (fn) => ipc.once("wire:decision", () => fn()),
  onLeave: (fn) => ipc.once("wire:leave", () => fn()),
  state: (code) => ipc.send("wire:state", code),
  network: (stage) => ipc.send("wire:network", stage),
});
