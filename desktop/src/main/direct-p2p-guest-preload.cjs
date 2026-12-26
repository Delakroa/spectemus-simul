const { contextBridge, ipcRenderer: ipc } = require("electron");
contextBridge.exposeInMainWorld("spectemusP2pGuest", {
  snapshot: () => ipc.invoke("direct-p2p-guest:snapshot"),
  preview: (link, name) => ipc.invoke("direct-p2p-guest:preview", link, name),
  confirm: (id) => ipc.invoke("direct-p2p-guest:confirm", id),
  stop: () => ipc.invoke("direct-p2p-guest:stop"),
  onState: (fn) =>
    ipc.on("direct-p2p-guest:state", (_event, state) => fn(state)),
});
