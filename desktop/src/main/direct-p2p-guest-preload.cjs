const { contextBridge, ipcRenderer: ipc } = require("electron");
contextBridge.exposeInMainWorld("spectemusP2pGuest", {
  onPart: (fn) =>
    ipc.on("direct-p2p-guest:part", (_e, id, seq, bytes) => fn(id, seq, bytes)),
  appended: (id, seq, displayed) =>
    ipc.invoke("direct-p2p-guest:appended", id, seq, displayed),
  failVideo: (id) => ipc.invoke("direct-p2p-guest:failVideo", id),
  snapshot: () => ipc.invoke("direct-p2p-guest:snapshot"),
  preview: (link, name) => ipc.invoke("direct-p2p-guest:preview", link, name),
  confirm: (id, recover) => ipc.invoke("direct-p2p-guest:confirm", id, recover),
  stop: () => ipc.invoke("direct-p2p-guest:stop"),
  onState: (fn) =>
    ipc.on("direct-p2p-guest:state", (_event, state) => fn(state)),
});
